// Write batch encoding, signing and decoding (docs/03-data-formats.md).

import { ed25519 } from '@noble/curves/ed25519';
import { type Bytes, BATCH_DOMAIN, Reader, Writer, hash, hashParts } from './bytes.js';
import { type Proof, type Neighbor, type Terminal, encodeProof, MAX_DEPTH } from './smt.js';

export const MAGIC = new TextEncoder().encode('PPJ1');
export const VERSION = 1;
export const SEGMENT_LEN = 4104;

export const LIMITS = {
    maxKeyLen: 1024,
    maxValueLen: 1024 * 1024,
    maxOps: 4096,
    maxRecordLen: 8 * 1024 * 1024,
} as const;

export type BatchOp = { op: 'put'; key: Bytes; value: Bytes } | { op: 'delete'; key: Bytes };

export interface BatchHeader {
    serviceId: number;
    shard: Bytes;
    seq: bigint;
    prevRoot: Bytes;
    newRoot: Bytes;
    signer: Bytes;
}

export function encodeBody(h: BatchHeader, ops: BatchOp[]): Bytes {
    const w = new Writer()
        .raw(MAGIC)
        .u8(VERSION)
        .u32(h.serviceId)
        .raw(h.shard)
        .u64(h.seq)
        .raw(h.prevRoot)
        .raw(h.newRoot)
        .raw(h.signer)
        .u32(ops.length);
    for (const op of ops) {
        if (op.op === 'put') w.u8(0).bytes(op.key).bytes(op.value);
        else w.u8(1).bytes(op.key);
    }
    return w.finish();
}

export function signingDigest(body: Bytes): Bytes {
    return hashParts(BATCH_DOMAIN, body);
}

export function segmentCount(recordLen: number): number {
    return Math.ceil((4 + recordLen) / SEGMENT_LEN);
}

export interface SignedBatch {
    header: BatchHeader;
    ops: BatchOp[];
    /** Work item payload: body, signature, proofs. */
    payload: Bytes;
    /** body ‖ signature: what refine exports to DA. */
    record: Bytes;
    recordHash: Bytes;
    /** Exports the work item must declare. */
    segmentCount: number;
}

/** `seed` is a 32-byte ed25519 secret seed. */
export function signBatch(seed: Bytes, header: Omit<BatchHeader, 'signer'>, ops: BatchOp[], proofs: Proof[]): SignedBatch {
    if (ops.length !== proofs.length) throw new Error('one proof per op');
    if (ops.length > LIMITS.maxOps) throw new Error(`batch has ${ops.length} ops, limit ${LIMITS.maxOps}`);
    const full: BatchHeader = { ...header, signer: ed25519.getPublicKey(seed) };
    const body = encodeBody(full, ops);
    const signature = ed25519.sign(signingDigest(body), seed);
    const record = new Writer().raw(body).raw(signature).finish();
    if (record.length > LIMITS.maxRecordLen) throw new Error(`record is ${record.length} bytes, limit ${LIMITS.maxRecordLen}`);
    const w = new Writer().raw(record);
    for (const p of proofs) encodeProof(p, w);
    return { header: full, ops, payload: w.finish(), record, recordHash: hash(record), segmentCount: segmentCount(record.length) };
}

// ---- Decoding, for the simulator and tools ----

function decodeProof(r: Reader): Proof {
    const lo = r.u8();
    const depth = lo | (r.u8() << 8);
    if (depth > MAX_DEPTH) throw new Error('decode: proof too deep');
    const bitmap = r.take(32);
    const siblings: Bytes[] = [];
    for (let i = 0; i < depth; i++) {
        const set = (bitmap[i >> 3]! >> (7 - (i & 7))) & 1;
        siblings.push(set ? r.array32() : new Uint8Array(32));
    }
    for (let i = depth; i < MAX_DEPTH; i++) {
        if ((bitmap[i >> 3]! >> (7 - (i & 7))) & 1) throw new Error('decode: bitmap past depth');
    }
    const t = r.u8();
    const terminal: Terminal = t === 0 ? { kind: 'empty' } : t === 1 ? { kind: 'leaf', kh: r.array32(), vh: r.array32() } : bad();
    const n = r.u8();
    const neighbor: Neighbor =
        n === 0
            ? { kind: 'none' }
            : n === 1
              ? { kind: 'leaf', kh: r.array32(), vh: r.array32() }
              : n === 2
                ? { kind: 'internal', left: r.array32(), right: r.array32() }
                : bad();
    return { siblings, terminal, neighbor };
}

function bad(): never {
    throw new Error('decode: bad tag');
}

export interface DecodedBatch {
    header: BatchHeader;
    ops: BatchOp[];
    body: Bytes;
    signature: Bytes;
    record: Bytes;
    proofs: Proof[];
}

export function decodeBatch(payload: Bytes): DecodedBatch {
    const r = new Reader(payload);
    const magic = r.take(4);
    if (magic.some((b, i) => b !== MAGIC[i]) || r.u8() !== VERSION) throw new Error('decode: bad magic');
    const header: BatchHeader = {
        serviceId: r.u32(),
        shard: r.array32(),
        seq: r.u64(),
        prevRoot: r.array32(),
        newRoot: r.array32(),
        signer: r.array32(),
    };
    const count = r.u32();
    if (count > LIMITS.maxOps) throw new Error('decode: too many ops');
    const ops: BatchOp[] = [];
    for (let i = 0; i < count; i++) {
        const tag = r.u8();
        const key = r.take(r.u32());
        if (tag === 0) ops.push({ op: 'put', key, value: r.take(r.u32()) });
        else if (tag === 1) ops.push({ op: 'delete', key });
        else bad();
    }
    const bodyLen = payload.length - r.remaining;
    const signature = r.take(64);
    const recordLen = payload.length - r.remaining;
    const proofs = ops.map(() => decodeProof(r));
    if (r.remaining !== 0) throw new Error('decode: trailing bytes');
    return {
        header,
        ops,
        body: payload.subarray(0, bodyLen),
        signature,
        record: payload.subarray(0, recordLen),
        proofs,
    };
}

/** Rebuild a SignedBatch from its payload, e.g. one read back from the WAL. */
export function signedFromPayload(payload: Bytes): SignedBatch {
    const d = decodeBatch(payload);
    return { header: d.header, ops: d.ops, payload, record: d.record, recordHash: hash(d.record), segmentCount: segmentCount(d.record.length) };
}

export function verifySignature(b: DecodedBatch): boolean {
    try {
        return ed25519.verify(b.signature, signingDigest(b.body), b.header.signer, { zip215: false });
    } catch {
        return false;
    }
}
