// Submitter for a real JAM node (PolkaJAM, JIP-2 RPC).
//
// For each sealed batch: build a one-item work package that declares the
// batch's export count, submit it, then watch the shard's entry in service
// storage until it shows this batch (committed), a different batch at that
// seq (rejected: someone else wrote the shard), or nothing within the
// timeout (retry).

import { type Bytes, Writer, eq, toHex } from './bytes.js';
import type { SignedBatch } from './batch.js';
import { chunk, encodeEnvelope, encodeWorkPackage } from './package.js';
import { JamRpc } from './rpc.js';
import type { Submitter, SubmitResult } from './submitter.js';

export interface JamRpcSubmitterOptions {
    rpc: JamRpc;
    serviceId: number;
    core?: number;
    /** Code hash of the authorizer that admits our packages, hosted by `authCodeHost`. */
    authorizerCodeHash: Bytes;
    authCodeHost?: number;
    authorizerConfig?: Bytes;
    authorization?: Bytes;
    /** Read state at finalized blocks (safe, slower) or best blocks (fast, can be reorged). */
    finality?: 'finalized' | 'best';
    /** How long to wait for a batch to show up in state. */
    commitTimeoutMs?: number;
    pollMs?: number;
    /** Encoded package limit, not counting extrinsics. Community tooling for PolkaJAM uses 200 KiB. */
    maxPackageBytes?: number;
    /** Payloads up to this size go inline; larger ones travel in extrinsics. */
    inlineMaxBytes?: number;
    /** Size of each extrinsic chunk when a batch travels in extrinsics. */
    extrinsicChunkBytes?: number;
    /**
     * Accumulate gas per work item. Default 200k: measured use is at most
     * ~48k per item on PolkaJAM v0.2.0 and doesn't depend on batch size
     * (docs/07). Asking for the protocol maximum (10M) would leave room for
     * only one item per package, since a package's items share that limit.
     * Must be at least the service's minimum item gas (10k as deployed by jamt).
     */
    accumulateGas?: bigint;
    log?: (msg: string) => void;
}

/** See JamRpcSubmitterOptions.accumulateGas. */
export const DEFAULT_ACCUMULATE_GAS = 200_000n;

export interface ShardOnChain {
    seq: bigint;
    root: Bytes;
    signer: Bytes;
    lastRecordHash: Bytes;
}

/** Where the service keeps a shard's entry: `"shard/" ‖ signer ‖ shard`. Shards are namespaced by their signing key. */
export function shardStorageKey(signer: Bytes, shard: Bytes): Bytes {
    return new Writer().raw(new TextEncoder().encode('shard/')).raw(signer).raw(shard).finish();
}

export function decodeShardState(b: Bytes): ShardOnChain {
    if (b.length !== 104) throw new Error(`shard state is ${b.length} bytes, expected 104`);
    return {
        seq: new DataView(b.buffer, b.byteOffset, 8).getBigUint64(0, true),
        root: b.slice(8, 40),
        signer: b.slice(40, 72),
        lastRecordHash: b.slice(72, 104),
    };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The batch can never fit: resubmitting won't help. */
class LimitError extends Error {}

export class JamRpcSubmitter implements Submitter {
    private readonly rpc: JamRpc;
    private readonly o: Required<Omit<JamRpcSubmitterOptions, 'accumulateGas' | 'log'>> & Pick<JamRpcSubmitterOptions, 'accumulateGas' | 'log'>;

    constructor(opts: JamRpcSubmitterOptions) {
        this.rpc = opts.rpc;
        this.o = {
            core: 0,
            authCodeHost: 0,
            authorizerConfig: new Uint8Array(),
            authorization: new Uint8Array(),
            finality: 'finalized',
            commitTimeoutMs: 90_000,
            pollMs: 2_000,
            maxPackageBytes: 200 * 1024,
            inlineMaxBytes: 64 * 1024,
            extrinsicChunkBytes: 1024 * 1024,
            ...opts,
        };
    }

    private log(msg: string): void {
        this.o.log?.(msg);
    }

    private async head(): Promise<string> {
        const b = this.o.finality === 'finalized' ? await this.rpc.finalizedBlock() : await this.rpc.bestBlock();
        return b.header_hash;
    }

    async readShard(shard: Bytes, signer: Bytes): Promise<ShardOnChain | null> {
        const v = await this.rpc.serviceValue(await this.head(), this.o.serviceId, shardStorageKey(signer, shard));
        return v === null ? null : decodeShardState(v);
    }

    async shardState(shard: Bytes, signer: Bytes) {
        const s = await this.readShard(shard, signer);
        return s ? { seq: s.seq, root: s.root, signer: s.signer } : null;
    }

    /**
     * Build the encoded work package for a batch, anchored at the latest
     * finalized block. Small batches go inline in the payload; larger ones
     * are split across extrinsics behind an envelope payload.
     */
    async buildPackage(batch: SignedBatch): Promise<{ pkg: Bytes; extrinsics: Bytes[] }> {
        const params = await this.rpc.parameters();
        const fin = await this.rpc.finalizedBlock();
        const lookup = await this.rpc.parent(fin.header_hash);
        const info = await this.rpc.serviceData(fin.header_hash, this.o.serviceId);
        if (!info) throw new Error(`service ${this.o.serviceId} not found on chain`);
        const codeHash = info.slice(1, 33); // after the version byte
        const inline = batch.payload.length <= this.o.inlineMaxBytes;
        const extrinsics = inline ? [] : chunk(batch.payload, this.o.extrinsicChunkBytes);
        const payload = inline ? batch.payload : encodeEnvelope(extrinsics.length, batch.payload.length);
        const limit = (name: string, value: number, max: unknown) => {
            if (typeof max === 'number' && value > max) throw new LimitError(`${name} ${value} exceeds the node's ${max}`);
        };
        limit('extrinsic count', extrinsics.length, params.max_extrinsics);
        limit('export count', batch.segmentCount, params.max_exports);
        const pkg = encodeWorkPackage({
            authCodeHost: this.o.authCodeHost,
            authorizerCodeHash: this.o.authorizerCodeHash,
            authorizerConfig: this.o.authorizerConfig,
            authorization: this.o.authorization,
            context: {
                anchor: Buffer.from(fin.header_hash, 'base64'),
                anchorSlot: fin.slot,
                stateRoot: await this.rpc.stateRoot(fin.header_hash),
                beefyRoot: await this.rpc.beefyRoot(fin.header_hash),
                lookupAnchor: Buffer.from(lookup.header_hash, 'base64'),
                lookupAnchorSlot: lookup.slot,
                lookupAnchorStateRoot: await this.rpc.stateRoot(lookup.header_hash),
                prerequisites: [],
            },
            items: [
                {
                    service: this.o.serviceId,
                    codeHash,
                    refineGasLimit: BigInt(params.max_refine_gas),
                    accumulateGasLimit: this.o.accumulateGas ?? DEFAULT_ACCUMULATE_GAS,
                    exportCount: batch.segmentCount,
                    payload,
                    extrinsics,
                },
            ],
        });
        limit('package size', pkg.length, this.o.maxPackageBytes);
        limit('input size', pkg.length + batch.payload.length * (inline ? 0 : 1), params.max_input);
        return { pkg, extrinsics };
    }

    async submit(batch: SignedBatch): Promise<SubmitResult> {
        const seq = batch.header.seq;
        // An earlier attempt may have landed after we gave up on it.
        const before = await this.readShard(batch.header.shard, batch.header.signer);
        const verdict = this.judge(before, batch);
        if (verdict) return verdict;

        let built: { pkg: Bytes; extrinsics: Bytes[] };
        try {
            built = await this.buildPackage(batch);
        } catch (e) {
            if (e instanceof LimitError) return { status: 'rejected', reason: e.message };
            return { status: 'retry', reason: `building package: ${(e as Error).message}` };
        }
        const { pkg, extrinsics } = built;
        try {
            await this.rpc.submitWorkPackage(this.o.core, pkg, extrinsics);
            const via = extrinsics.length ? `${extrinsics.length} extrinsic(s), ${batch.payload.length} bytes` : 'inline';
            this.log(`batch seq ${seq}: submitted ${pkg.length}-byte package (${via}), ${batch.segmentCount} exports`);
        } catch (e) {
            return { status: 'retry', reason: `submit: ${(e as Error).message}` };
        }

        const deadline = Date.now() + this.o.commitTimeoutMs;
        while (Date.now() < deadline) {
            await sleep(this.o.pollMs);
            let s: ShardOnChain | null;
            try {
                s = await this.readShard(batch.header.shard, batch.header.signer);
            } catch (e) {
                this.log(`batch seq ${seq}: state read failed: ${(e as Error).message}`);
                continue;
            }
            const v = this.judge(s, batch);
            if (v) return v;
        }
        return { status: 'retry', reason: `not in state after ${this.o.commitTimeoutMs} ms` };
    }

    /** What the shard's on-chain entry says about this batch, or null if it's still pending. */
    private judge(s: ShardOnChain | null, batch: SignedBatch): SubmitResult | null {
        const seq = batch.header.seq;
        if (!s || s.seq < seq) return null;
        if (s.seq === seq && eq(s.lastRecordHash, batch.recordHash)) return { status: 'committed', seq, root: s.root };
        if (s.seq === seq) return { status: 'rejected', reason: `seq ${seq} was committed with a different record (${toHex(s.lastRecordHash).slice(0, 16)}...)` };
        // s.seq > seq: our batch is buried under later ones. We only know it
        // committed if this adapter wrote those, which it can't have yet.
        return { status: 'rejected', reason: `shard already at seq ${s.seq}, past batch ${seq}` };
    }
}
