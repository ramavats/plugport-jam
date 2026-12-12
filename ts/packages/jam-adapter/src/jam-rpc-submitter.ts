// Submitter for a real JAM node (PolkaJAM, JIP-2 RPC).
//
// For each sealed batch: build a one-item work package that declares the
// batch's export count, submit it, then watch the shard's entry in service
// storage until it shows this batch (committed), a different batch at that
// seq (rejected: someone else wrote the shard), or nothing within the
// timeout (retry).

import { type Bytes, Writer, eq, toHex } from './bytes.js';
import type { SignedBatch } from './batch.js';
import { encodeWorkPackage } from './package.js';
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
    /** Encoded package limit. Community tooling for PolkaJAM uses 200 KiB. */
    maxPackageBytes?: number;
    /** Accumulate gas per item. Defaults to the protocol maximum. */
    accumulateGas?: bigint;
    log?: (msg: string) => void;
}

export interface ShardOnChain {
    seq: bigint;
    root: Bytes;
    signer: Bytes;
    lastRecordHash: Bytes;
}

export function shardStorageKey(shard: Bytes): Bytes {
    return new Writer().raw(new TextEncoder().encode('shard/')).raw(shard).finish();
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

    async readShard(shard: Bytes): Promise<ShardOnChain | null> {
        const v = await this.rpc.serviceValue(await this.head(), this.o.serviceId, shardStorageKey(shard));
        return v === null ? null : decodeShardState(v);
    }

    async shardState(shard: Bytes) {
        const s = await this.readShard(shard);
        return s ? { seq: s.seq, root: s.root } : null;
    }

    /** Build the encoded work package for a batch, anchored at the latest finalized block. */
    async buildPackage(batch: SignedBatch): Promise<Bytes> {
        const params = await this.rpc.parameters();
        const fin = await this.rpc.finalizedBlock();
        const lookup = await this.rpc.parent(fin.header_hash);
        const info = await this.rpc.serviceData(fin.header_hash, this.o.serviceId);
        if (!info) throw new Error(`service ${this.o.serviceId} not found on chain`);
        const codeHash = info.slice(1, 33); // after the version byte
        return encodeWorkPackage({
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
                    accumulateGasLimit: this.o.accumulateGas ?? BigInt(params.max_accumulate_gas),
                    exportCount: batch.segmentCount,
                    payload: batch.payload,
                },
            ],
        });
    }

    async submit(batch: SignedBatch): Promise<SubmitResult> {
        const seq = batch.header.seq;
        // An earlier attempt may have landed after we gave up on it.
        const before = await this.readShard(batch.header.shard);
        const verdict = this.judge(before, batch);
        if (verdict) return verdict;

        let pkg: Bytes;
        try {
            pkg = await this.buildPackage(batch);
        } catch (e) {
            return { status: 'retry', reason: `building package: ${(e as Error).message}` };
        }
        if (pkg.length > this.o.maxPackageBytes) {
            return { status: 'rejected', reason: `package is ${pkg.length} bytes, limit ${this.o.maxPackageBytes}` };
        }
        try {
            await this.rpc.submitWorkPackage(this.o.core, pkg);
            this.log(`batch seq ${seq}: submitted ${pkg.length}-byte package, ${batch.segmentCount} exports`);
        } catch (e) {
            return { status: 'retry', reason: `submit: ${(e as Error).message}` };
        }

        const deadline = Date.now() + this.o.commitTimeoutMs;
        while (Date.now() < deadline) {
            await sleep(this.o.pollMs);
            let s: ShardOnChain | null;
            try {
                s = await this.readShard(batch.header.shard);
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
