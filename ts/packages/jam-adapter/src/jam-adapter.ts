// JamAdapter: PlugPort's KVAdapter backed by the plugport-kv JAM service.
//
// Reads come from the local replica. Writes are applied to the replica, a
// Merkle proof is recorded for each one, and they are grouped into a signed
// batch per slot. Batches go to JAM one at a time, in seq order. See
// docs/01-architecture.md.
//
// One shard per adapter. The replica lives in memory; with `dataDir` set it
// is also kept on disk (snapshot plus write-ahead log, see replica-store.ts)
// so a restarted gateway resumes its shard.

import { ed25519 } from '@noble/curves/ed25519';
import { type Bytes, ZERO, eq, hash, shardId, toHex, utf8 } from './bytes.js';
import { type BatchOp, LIMITS, type SignedBatch, signBatch, signedFromPayload } from './batch.js';
import type { DiagnosticAdapter, KVAdapter, KVEntry, ScanOptions } from './kv-types.js';
import { type RecoveredState, ReplicaStore } from './replica-store.js';
import { type Proof, SparseMerkleTree, verifyProof } from './smt.js';
import type { ShardState, Submitter } from './submitter.js';

export type AckMode = 'local' | 'anchored';

export interface JamAdapterOptions {
    serviceId: number;
    /** Shard this adapter writes. Its id is H("plugport/shard/v1" ‖ name). */
    shardName: string;
    /** 32-byte ed25519 seed of the gateway's batch-signing key. */
    signingSeed: Uint8Array;
    submitter: Submitter;
    /** `local` (default): resolve once applied to the replica. `anchored`: once committed on JAM. */
    ack?: AckMode;
    /** How long a batch stays open. Defaults to one JAM slot, 6000 ms. */
    batchWindowMs?: number;
    maxOpsPerBatch?: number;
    /**
     * Payload budget per batch (body, signature and proofs). Defaults to
     * 4 MiB: batches over 64 KiB travel in work-item extrinsics, and 4 MiB of
     * value bytes costs about 840M refine gas against the 1B budget measured
     * on PolkaJAM v0.2.0. A single batchWrite larger than this is refused.
     */
    maxPayloadBytes?: number;
    /**
     * Estimated refine gas per batch. Batches close before the estimate
     * passes this. Defaults to 800M of the 1B budget; the estimate itself is
     * deliberately pessimistic (see GAS in this file).
     */
    maxRefineGas?: number;
    /** Resubmissions of one batch before the adapter halts. */
    maxRetries?: number;
    retryDelayMs?: number;
    /**
     * Directory for this shard's replica store. With it, writes are on disk
     * before they are acked and the adapter can reopen a shard that already
     * has state on-chain. Without it the replica is memory-only.
     */
    dataDir?: string;
    /** Checkpoint (snapshot + fresh WAL) after this many committed batches. Default 64. */
    checkpointEveryBatches?: number;
    /** ... or once the WAL is this large. Default 64 MiB. */
    checkpointWalBytes?: number;
}

interface Waiter {
    resolve: () => void;
    reject: (e: Error) => void;
}

interface OpenBatch {
    ops: BatchOp[];
    proofs: Proof[];
    startRoot: Bytes;
    bytes: number;
    gas: number;
    waiters: Waiter[];
    timer: ReturnType<typeof setTimeout> | null;
}

interface SealedBatch {
    signed: SignedBatch;
    tree: SparseMerkleTree;
    waiters: Waiter[];
    /** Resolves once the batch is in the WAL; it is submitted only after that. */
    durable: Promise<void>;
}

export interface ProvenRead {
    value: Buffer | null;
    proof: Proof;
    /** Root and seq the proof is against: the latest committed state. */
    root: Bytes;
    seq: bigint;
    /** True if the replica has a newer, not yet committed value for this key. */
    pending: boolean;
}

/** Thrown for every write after a batch is refused on-chain: the replica no longer matches JAM. */
export class AdapterHaltedError extends Error {}

/** The shard can't be opened from what is on disk and on-chain. */
export class ReplicaRecoveryError extends Error {}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Refine gas model, from measurements on PolkaJAM v0.2.0 (docs/07): ~3.1M
 * fixed (mostly the signature check), ~267k per small put with a ~300-key
 * tree, ~197 per value byte. Per-op cost grows with tree depth (log2 of the
 * key count), so perOp is set for trees about 2.5x deeper than measured.
 */
const GAS = { fixed: 5_000_000, perOp: 650_000, perByte: 220 } as const;

/** Header (149) and signature (64). */
const BATCH_OVERHEAD = 213;
/** depth (2) + bitmap (32) + 48 siblings + terminal (65) + neighbor (65). */
const PROOF_BUDGET = 2 + 32 + 48 * 32 + 65 + 65;

function opBytes(o: BatchOp): number {
    return 1 + 4 + o.key.length + (o.op === 'put' ? 4 + o.value.length : 0);
}

export class JamAdapter implements KVAdapter, DiagnosticAdapter {
    readonly shard: Bytes;
    private readonly ack: AckMode;
    private readonly windowMs: number;
    private readonly maxOps: number;
    private readonly maxPayload: number;
    private readonly maxGas: number;
    private readonly maxRetries: number;
    private readonly retryDelayMs: number;
    /** The gateway's batch-signing public key. Shards are namespaced by it on-chain. */
    readonly signer: Bytes;
    private readonly ckptEvery: number;
    private readonly ckptBytes: number;
    private store: ReplicaStore | null = null;
    private sinceCheckpoint = 0;

    // Replica
    private data = new Map<string, Buffer>();
    private sortedKeys: string[] = [];
    private dirty = false;
    private tree = SparseMerkleTree.empty();

    // Chain view
    private anchoredTree = SparseMerkleTree.empty();
    /** Committed key/values, kept only with a replica store (for snapshots). Shares value buffers with `data`. */
    private anchoredData: Map<string, Buffer> | null = null;
    private anchoredSeq = 0n;
    private nextSeq = 1n;

    private open: OpenBatch | null = null;
    private queue: SealedBatch[] = [];
    private pumping: Promise<void> | null = null;
    private halted: AdapterHaltedError | null = null;

    private constructor(private readonly opts: JamAdapterOptions) {
        if (opts.signingSeed.length !== 32) throw new Error('signingSeed must be 32 bytes');
        this.shard = shardId(opts.shardName);
        this.ack = opts.ack ?? 'local';
        this.windowMs = opts.batchWindowMs ?? 6000;
        // ~268k refine gas per small put at shallow trees, growing with depth:
        // 1024 ops stays well inside the 1B budget.
        this.maxOps = Math.min(opts.maxOpsPerBatch ?? 1024, LIMITS.maxOps);
        this.maxPayload = Math.min(opts.maxPayloadBytes ?? 4 * 1024 * 1024, LIMITS.maxRecordLen);
        this.maxGas = opts.maxRefineGas ?? 800_000_000;
        this.maxRetries = opts.maxRetries ?? 5;
        this.retryDelayMs = opts.retryDelayMs ?? 1000;
        this.signer = ed25519.getPublicKey(opts.signingSeed);
        this.ckptEvery = opts.checkpointEveryBatches ?? 64;
        this.ckptBytes = opts.checkpointWalBytes ?? 64 * 1024 * 1024;
    }

    /**
     * Open an adapter for a shard. A shard with state on-chain opens only
     * from a replica store (`dataDir`) whose contents reach the chain's seq
     * and match its root: this gateway's own, or a snapshot copied from a
     * peer. Rebuilding from DA alone is phase 4.
     */
    static async open(opts: JamAdapterOptions): Promise<JamAdapter> {
        const a = new JamAdapter(opts);
        const onChain = await opts.submitter.shardState(a.shard, a.signer);
        if (opts.dataDir) {
            const { store, recovered } = await ReplicaStore.open(opts.dataDir, a.shard);
            a.store = store;
            try {
                a.recover(recovered, onChain);
            } catch (e) {
                await store.close();
                throw e;
            }
        } else if (onChain && !eq(onChain.root, ZERO)) {
            throw new ReplicaRecoveryError(
                `shard "${opts.shardName}" already has state at seq ${onChain.seq}; open it with the dataDir that holds its replica`,
            );
        } else if (onChain) {
            a.anchoredSeq = onChain.seq;
            a.nextSeq = onChain.seq + 1n;
        }
        return a;
    }

    /**
     * Rebuild the replica from the store: snapshot, then sealed batches, then
     * the batch that was open. The state at the chain's seq must match the
     * chain's root. Sealed batches past it are resubmitted as they are.
     */
    private recover(rec: RecoveredState, chain: ShardState | null): void {
        const fail = (m: string) => new ReplicaRecoveryError(`shard "${this.opts.shardName}": ${m}`);
        const data = new Map<string, Buffer>(rec.snapshot?.entries ?? []);
        let tree = SparseMerkleTree.empty();
        for (const [k, v] of data) tree = tree.put(hash(utf8(k)), hash(v));
        const snapSeq = rec.snapshot?.seq ?? 0n;
        if (rec.snapshot && !eq(tree.root, rec.snapshot.root)) throw fail('snapshot contents do not match its root');

        const chainSeq = chain?.seq ?? 0n;
        const chainRoot = chain?.root ?? ZERO;
        if (chainSeq < snapSeq) {
            throw fail(`local snapshot is at seq ${snapSeq} but the chain is at ${chainSeq} (different service, chain or signing key?)`);
        }
        let anchored: { tree: SparseMerkleTree; data: Map<string, Buffer> } | null = chainSeq === snapSeq ? { tree, data: new Map(data) } : null;
        const pending: SealedBatch[] = [];
        let next = snapSeq + 1n;
        for (const payload of rec.sealed) {
            const signed = signedFromPayload(payload);
            const h = signed.header;
            if (h.seq !== next) throw fail(`WAL has batch seq ${h.seq} where ${next} was expected`);
            if (!eq(h.shard, this.shard) || h.serviceId !== this.opts.serviceId) throw fail(`WAL batch seq ${h.seq} is for another shard or service`);
            if (!eq(h.signer, this.signer)) throw fail(`WAL batch seq ${h.seq} was signed by another key; start with the same signing seed`);
            if (!eq(h.prevRoot, tree.root)) throw fail(`WAL batch seq ${h.seq} does not follow from the state before it`);
            for (const op of signed.ops) {
                applyToMap(data, op);
                tree = applyToTree(tree, op);
            }
            if (!eq(h.newRoot, tree.root)) throw fail(`WAL batch seq ${h.seq} does not produce its declared root`);
            if (h.seq === chainSeq) anchored = { tree, data: new Map(data) };
            if (h.seq > chainSeq) pending.push({ signed, tree, waiters: [], durable: Promise.resolve() });
            next++;
        }
        if (!anchored) {
            throw fail(`the chain is at seq ${chainSeq} but the local replica only reaches ${next - 1n}; it needs a newer snapshot`);
        }
        if (!eq(anchored.tree.root, chainRoot)) {
            throw fail(`local state at seq ${chainSeq} does not match the chain's root; the replica diverged`);
        }

        this.data = data;
        this.dirty = true;
        this.tree = tree;
        this.anchoredTree = anchored.tree;
        this.anchoredData = anchored.data;
        this.anchoredSeq = chainSeq;
        this.nextSeq = next;
        this.queue = pending;
        if (rec.openOps.length > 0) {
            // Re-open the batch that was open, with proofs against the current tree.
            const batch = this.ensureOpen();
            for (const op of rec.openOps) {
                this.apply(op, batch);
                batch.bytes += opBytes(op) + PROOF_BUDGET;
                batch.gas += GAS.perOp + GAS.perByte * opBytes(op);
            }
        }
        if (this.queue.length > 0) this.kick();
    }

    // ---- Reads (replica) ----

    async get(key: string): Promise<Buffer | null> {
        return this.data.get(key) ?? null;
    }

    async has(key: string): Promise<boolean> {
        return this.data.has(key);
    }

    async scan(options: ScanOptions): Promise<KVEntry[]> {
        const keys = this.sorted();
        const { prefix, startKey, endKey, limit, reverse } = options;
        let lo = 0;
        let hi = keys.length;
        if (prefix) {
            lo = this.lowerBound(prefix);
            hi = this.lowerBound(prefixEnd(prefix));
        }
        if (startKey) lo = Math.max(lo, this.lowerBound(startKey));
        if (endKey) hi = Math.min(hi, this.lowerBound(endKey));
        const max = limit ?? Infinity;
        const out: KVEntry[] = [];
        if (reverse) {
            for (let i = hi - 1; i >= lo && out.length < max; i--) out.push({ key: keys[i]!, value: this.data.get(keys[i]!)! });
        } else {
            for (let i = lo; i < hi && out.length < max; i++) out.push({ key: keys[i]!, value: this.data.get(keys[i]!)! });
        }
        return out;
    }

    async count(prefix?: string): Promise<number> {
        if (!prefix) return this.data.size;
        return this.lowerBound(prefixEnd(prefix)) - this.lowerBound(prefix);
    }

    /** A read a client can check against the shard's root on JAM. */
    async getWithProof(key: string): Promise<ProvenRead> {
        const kh = hash(utf8(key));
        const proof = this.anchoredTree.prove(kh);
        const current = this.data.get(key) ?? null;
        const t = proof.terminal;
        const anchoredHasKey = t.kind === 'leaf' && eq(t.kh, kh);
        const matches = current === null ? !anchoredHasKey : anchoredHasKey && eq(t.vh, hash(current));
        return { value: matches ? current : null, proof, root: this.anchoredTree.root, seq: this.anchoredSeq, pending: !matches };
    }

    // ---- Writes ----

    async put(key: string, value: Buffer | Uint8Array): Promise<void> {
        return this.batchWrite([{ key, value }], []);
    }

    async delete(key: string): Promise<boolean> {
        const existed = this.data.has(key);
        await this.batchWrite([], [key]);
        return existed;
    }

    async clear(): Promise<void> {
        await this.batchWrite([], [...this.data.keys()]);
    }

    /**
     * All of it is applied to the replica, or (on error) none of it. On-chain
     * it lands in one batch when it fits in one, so it is atomic there too;
     * a larger write spreads over consecutive batches (PlugPort's bulk
     * inserts write up to 5000 documents at once). Only a single op too big
     * for any batch is refused.
     */
    async batchWrite(puts: { key: string; value: Buffer | Uint8Array }[], deletes: string[]): Promise<void> {
        if (this.halted) throw this.halted;
        const ops: BatchOp[] = [];
        for (const { key, value } of puts) {
            const k = utf8(key);
            // InMemoryKVStore takes strings too (Buffer.from); keep that rather than store them empty.
            const v = typeof value === 'string' ? utf8(value) : new Uint8Array(value);
            if (k.length > LIMITS.maxKeyLen) throw new Error(`key longer than ${LIMITS.maxKeyLen} bytes`);
            if (v.length > LIMITS.maxValueLen) throw new Error(`value larger than ${LIMITS.maxValueLen} bytes`);
            ops.push({ op: 'put', key: k, value: v });
        }
        // Same order as InMemoryKVStore.batchWrite: puts, then deletes. Deleting
        // a missing key is a no-op, and the service rejects proofs for those.
        const willExist = new Set([...puts.map((p) => p.key)]);
        for (const key of deletes) {
            if (this.data.has(key) || willExist.has(key)) {
                ops.push({ op: 'delete', key: utf8(key) });
                willExist.delete(key);
            }
        }
        if (ops.length === 0) return;

        // Upper estimate of what each op adds to the payload: the op itself
        // plus a proof of at most 48 non-zero siblings (a tree of ~2^48 keys).
        const sizes = ops.map((o) => opBytes(o) + PROOF_BUDGET);
        const gases = ops.map((o) => GAS.perOp + GAS.perByte * opBytes(o));
        sizes.forEach((size, i) => {
            if (BATCH_OVERHEAD + size > this.maxPayload) throw new Error(`a write needs about ${size} payload bytes; one batch holds ${this.maxPayload}`);
            if (GAS.fixed + gases[i]! > this.maxGas) throw new Error(`a write needs about ${gases[i]} refine gas; one batch is budgeted ${this.maxGas}`);
        });
        const total = { ops: ops.length, bytes: sizes.reduce((a, b) => a + b, 0), gas: gases.reduce((a, b) => a + b, 0) };
        const fits = (b: OpenBatch, add: { ops: number; bytes: number; gas: number }) =>
            b.ops.length + add.ops <= this.maxOps && b.bytes + add.bytes <= this.maxPayload && b.gas + add.gas <= this.maxGas;
        const empty = (): OpenBatch => ({ ops: [], proofs: [], startRoot: ZERO, bytes: BATCH_OVERHEAD, gas: GAS.fixed, waiters: [], timer: null });
        const fitsOne = fits(empty(), total);
        // Keep a write that fits in one batch inside one batch, so it stays atomic on-chain.
        if (fitsOne && this.open && !fits(this.open, total)) this.seal();

        // WAL order must match batch order: a batch's ops records come before
        // its sealed record, so ops are logged per batch they land in.
        const logged: Promise<void>[] = [];
        let group: BatchOp[] = [];
        let batch = this.ensureOpen();
        ops.forEach((op, i) => {
            const add = { ops: 1, bytes: sizes[i]!, gas: gases[i]! };
            if (batch.ops.length > 0 && !fits(batch, add)) {
                if (this.store && group.length > 0) logged.push(this.store.appendOps(group));
                group = [];
                this.seal();
                batch = this.ensureOpen();
            }
            this.apply(op, batch);
            batch.bytes += add.bytes;
            batch.gas += add.gas;
            group.push(op);
        });
        if (this.store && group.length > 0) logged.push(this.store.appendOps(group));

        // Batches commit in order, so the last one committing covers the rest.
        const last = batch;
        const committed = this.ack === 'anchored' ? new Promise<void>((resolve, reject) => last.waiters.push({ resolve, reject })) : null;
        committed?.catch(() => {}); // awaited below, unless the WAL write fails first
        try {
            await Promise.all(logged);
        } catch (e) {
            this.halt(`could not write the WAL: ${(e as Error).message}`, 'store');
            throw this.halted;
        }
        if (committed) await committed;
    }

    /** Seal the open batch and wait until everything submitted so far is committed. */
    async flush(): Promise<void> {
        if (this.halted) throw this.halted;
        this.seal();
        while (this.pumping) await this.pumping;
        if (this.halted) throw this.halted;
    }

    /** Flush, then checkpoint and close the replica store. */
    async close(): Promise<void> {
        try {
            await this.flush();
            if (this.store) await this.checkpoint();
        } finally {
            await this.store?.close();
            this.store = null;
        }
    }

    // ---- Diagnostics ----

    getKeyCount(): number {
        return this.data.size;
    }

    getEstimatedSizeBytes(): number {
        let n = 0;
        for (const [k, v] of this.data) n += k.length * 2 + v.length;
        return n;
    }

    /** Latest committed seq and root, as the adapter last saw them. */
    get anchored(): { seq: bigint; root: Bytes } {
        return { seq: this.anchoredSeq, root: this.anchoredTree.root };
    }

    get pendingBatches(): number {
        return this.queue.length + (this.open ? 1 : 0);
    }

    // ---- Internals ----

    private apply(op: BatchOp, batch: OpenBatch): void {
        const kh = hash(op.key);
        batch.proofs.push(this.tree.prove(kh));
        batch.ops.push(op);
        const key = new TextDecoder().decode(op.key);
        if (op.op === 'put') {
            this.tree = this.tree.put(kh, hash(op.value));
            if (!this.data.has(key)) this.dirty = true;
            this.data.set(key, asBuffer(op.value));
        } else {
            this.tree = this.tree.delete(kh);
            if (this.data.delete(key)) this.dirty = true;
        }
    }

    private ensureOpen(): OpenBatch {
        if (!this.open) {
            const b: OpenBatch = { ops: [], proofs: [], startRoot: this.tree.root, bytes: BATCH_OVERHEAD, gas: GAS.fixed, waiters: [], timer: null };
            b.timer = setTimeout(() => {
                if (this.open === b) this.seal();
            }, this.windowMs);
            this.open = b;
        }
        return this.open;
    }

    private seal(): void {
        const b = this.open;
        if (!b) return;
        this.open = null;
        if (b.timer) clearTimeout(b.timer);
        if (b.ops.length === 0) {
            b.waiters.forEach((w) => w.resolve());
            return;
        }
        const signed = signBatch(
            this.opts.signingSeed,
            { serviceId: this.opts.serviceId, shard: this.shard, seq: this.nextSeq++, prevRoot: b.startRoot, newRoot: this.tree.root },
            b.ops,
            b.proofs,
        );
        const durable = this.store ? this.store.appendSealed(signed.payload) : Promise.resolve();
        durable.catch(() => {}); // handled in pump()
        this.queue.push({ signed, tree: this.tree, waiters: b.waiters, durable });
        this.kick();
    }

    private checkpoint(): Promise<void> {
        this.sinceCheckpoint = 0;
        return this.store!.checkpoint(
            { seq: this.anchoredSeq, root: this.anchoredTree.root, entries: this.anchoredData! },
            this.queue.map((q) => q.signed.payload),
            this.open?.ops ?? [],
        );
    }

    private kick(): void {
        if (this.pumping) return;
        this.pumping = this.pump().finally(() => {
            this.pumping = null;
            // A batch sealed after the loop's last check but before this
            // callback would otherwise sit in the queue unsent.
            if (this.queue.length > 0 && !this.halted) this.kick();
        });
    }

    private async pump(): Promise<void> {
        while (this.queue.length > 0 && !this.halted) {
            const batch = this.queue[0]!;
            try {
                await batch.durable;
            } catch (e) {
                this.halt(`could not write the WAL: ${(e as Error).message}`, 'store');
                break;
            }
            let attempt = 0;
            for (;;) {
                const res = await this.opts.submitter.submit(batch.signed);
                if (res.status === 'committed') {
                    this.queue.shift();
                    this.anchoredTree = batch.tree;
                    this.anchoredSeq = res.seq;
                    if (this.anchoredData) for (const op of batch.signed.ops) applyToMap(this.anchoredData, op);
                    batch.waiters.forEach((w) => w.resolve());
                    if (this.store && (++this.sinceCheckpoint >= this.ckptEvery || this.store.walBytes >= this.ckptBytes)) {
                        this.checkpoint().catch((e) => this.halt(`checkpoint failed: ${(e as Error).message}`, 'store'));
                    }
                    break;
                }
                if (res.status === 'retry' && attempt < this.maxRetries) {
                    attempt++;
                    await sleep(this.retryDelayMs * attempt);
                    continue;
                }
                this.halt(`batch seq ${batch.signed.header.seq} ${res.status === 'rejected' ? 'rejected' : 'gave up after retries'}: ${res.reason}`);
                break;
            }
        }
    }

    private halt(reason: string, cause: 'chain' | 'store' = 'chain'): void {
        if (this.halted) return;
        const what = cause === 'chain' ? 'replica diverged from chain' : 'replica store failed';
        this.halted = new AdapterHaltedError(`JAM adapter halted, ${what}. ${reason}`);
        const err = this.halted;
        for (const b of this.queue) b.waiters.forEach((w) => w.reject(err));
        this.queue = [];
        if (this.open) {
            if (this.open.timer) clearTimeout(this.open.timer);
            this.open.waiters.forEach((w) => w.reject(err));
            this.open = null;
        }
    }

    private sorted(): string[] {
        if (this.dirty) {
            this.sortedKeys = [...this.data.keys()].sort();
            this.dirty = false;
        }
        return this.sortedKeys;
    }

    private lowerBound(key: string): number {
        const keys = this.sorted();
        let lo = 0;
        let hi = keys.length;
        while (lo < hi) {
            const mid = (lo + hi) >>> 1;
            if (keys[mid]! < key) lo = mid + 1;
            else hi = mid;
        }
        return lo;
    }
}

function asBuffer(b: Uint8Array): Buffer {
    return Buffer.from(b.buffer, b.byteOffset, b.byteLength);
}

function applyToMap(data: Map<string, Buffer>, op: BatchOp): void {
    const key = new TextDecoder().decode(op.key);
    if (op.op === 'put') data.set(key, asBuffer(op.value));
    else data.delete(key);
}

function applyToTree(tree: SparseMerkleTree, op: BatchOp): SparseMerkleTree {
    return op.op === 'put' ? tree.put(hash(op.key), hash(op.value)) : tree.delete(hash(op.key));
}

function prefixEnd(prefix: string): string {
    return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

/**
 * Check a ProvenRead against a root read from JAM. `value` null means the
 * read claims the key is absent.
 */
export function verifyRead(root: Bytes, key: string, value: Uint8Array | null, proof: Proof): boolean {
    const kh = hash(utf8(key));
    try {
        verifyProof(root, kh, proof);
    } catch {
        return false;
    }
    const t = proof.terminal;
    if (value === null) return t.kind === 'empty' || !eq(t.kh, kh);
    return t.kind === 'leaf' && eq(t.kh, kh) && eq(t.vh, hash(value));
}
