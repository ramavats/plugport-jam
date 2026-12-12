// How sealed batches reach JAM.
//
// The real submitter (phase 1) wraps a batch in a work package for a JAM
// node and watches service state for the new root. Until node builder APIs
// settle, the adapter only depends on this interface.
//
// SimulatedJam runs the same checks as the Rust service in-process, so the
// adapter and the gateway can be tested end-to-end without a node.

import { type Bytes, ZERO, eq, hash, toHex } from './bytes.js';
import { type SignedBatch, decodeBatch, verifySignature } from './batch.js';
import { ProofError, applyDelete, applyPut } from './smt.js';

export type SubmitResult =
    | { status: 'committed'; seq: bigint; root: Bytes }
    /** Definitively refused: retrying the same batch won't help. */
    | { status: 'rejected'; reason: string }
    /** Didn't land this time (not guaranteed, timed out, ...): resubmit the same batch. */
    | { status: 'retry'; reason: string };

export interface ShardState {
    seq: bigint;
    root: Bytes;
    signer: Bytes;
}

export interface Submitter {
    /** Resolves when the batch is committed on-chain or can't be. */
    submit(batch: SignedBatch): Promise<SubmitResult>;
    /** The committed state of `signer`'s shard, or null if it has none yet. */
    shardState(shard: Bytes, signer: Bytes): Promise<ShardState | null>;
}

export interface ShardRecord {
    seq: bigint;
    root: Bytes;
    signer: Bytes;
    lastRecordHash: Bytes;
}

export class SimulatedJam implements Submitter {
    private shards = new Map<string, ShardRecord>();
    /** Records "exported to DA", by record hash. */
    readonly da = new Map<string, Bytes>();
    /** Set to make the next N submissions fail with `retry`, to test resubmission. */
    failNext = 0;

    constructor(readonly serviceId: number) {}

    async submit(batch: SignedBatch): Promise<SubmitResult> {
        if (this.failNext > 0) {
            this.failNext--;
            return { status: 'retry', reason: 'simulated: work package not guaranteed' };
        }
        // refine
        let b;
        try {
            b = decodeBatch(batch.payload);
        } catch (e) {
            return { status: 'rejected', reason: `malformed: ${(e as Error).message}` };
        }
        const h = b.header;
        if (h.serviceId !== this.serviceId) return { status: 'rejected', reason: 'wrong service' };
        if (!verifySignature(b)) return { status: 'rejected', reason: 'bad signature' };
        let root = h.prevRoot;
        try {
            b.ops.forEach((op, i) => {
                const kh = hash(op.key);
                root = op.op === 'put' ? applyPut(root, kh, hash(op.value), b.proofs[i]!) : applyDelete(root, kh, b.proofs[i]!);
            });
        } catch (e) {
            if (e instanceof ProofError) return { status: 'rejected', reason: `invalid proof: ${e.message}` };
            throw e;
        }
        if (!eq(root, h.newRoot)) return { status: 'rejected', reason: 'root mismatch' };
        const recordHash = hash(b.record);
        this.da.set(toHex(recordHash), b.record);

        // accumulate
        const key = stateKey(h.signer, h.shard);
        const cur = this.shards.get(key);
        if (!cur) {
            if (h.seq !== 1n || !eq(h.prevRoot, ZERO)) return { status: 'rejected', reason: `unclaimed shard needs seq 1, got ${h.seq}` };
        } else {
            if (!eq(cur.signer, h.signer)) return { status: 'rejected', reason: 'wrong signer' };
            if (h.seq === cur.seq && eq(cur.lastRecordHash, recordHash)) {
                // Already committed (an earlier attempt landed): report success.
                return { status: 'committed', seq: cur.seq, root: cur.root };
            }
            if (h.seq !== cur.seq + 1n) return { status: 'rejected', reason: `wrong seq: expected ${cur.seq + 1n}, got ${h.seq}` };
            if (!eq(h.prevRoot, cur.root)) return { status: 'rejected', reason: 'prev root mismatch' };
        }
        this.shards.set(key, { seq: h.seq, root, signer: h.signer, lastRecordHash: recordHash });
        return { status: 'committed', seq: h.seq, root };
    }

    async shardState(shard: Bytes, signer: Bytes) {
        const s = this.shards.get(stateKey(signer, shard));
        return s ? { seq: s.seq, root: s.root, signer: s.signer } : null;
    }

    /** The full stored entry, as the service keeps it under "shard/" ‖ signer ‖ shard. */
    shardRecord(signer: Bytes, shard: Bytes): ShardRecord | undefined {
        return this.shards.get(stateKey(signer, shard));
    }
}

function stateKey(signer: Bytes, shard: Bytes): string {
    return toHex(signer) + toHex(shard);
}
