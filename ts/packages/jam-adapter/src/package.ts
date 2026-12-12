// JAM work-package encoding (Gray Paper codec, as jam-types 0.2.0 encodes
// it). Checked byte-for-byte against jam-types by test/package.test.ts.

import { type Bytes, Writer, hash } from './bytes.js';

/** GP variable-length natural. */
export function natural(x: bigint | number): Bytes {
    let v = BigInt(x);
    if (v < 0n) throw new Error('natural: negative');
    if (v < 128n) return Uint8Array.of(Number(v));
    for (let l = 1; l < 8; l++) {
        if (v < 1n << BigInt(7 * (l + 1))) {
            const out = new Uint8Array(1 + l);
            const low = v & ((1n << BigInt(8 * l)) - 1n);
            out[0] = 256 - (1 << (8 - l)) + Number(v >> BigInt(8 * l));
            for (let i = 0; i < l; i++) out[1 + i] = Number((low >> BigInt(8 * i)) & 0xffn);
            return out;
        }
    }
    if (v >= 1n << 64n) throw new Error('natural: too large');
    const out = new Uint8Array(9);
    out[0] = 0xff;
    for (let i = 0; i < 8; i++) {
        out[1 + i] = Number(v & 0xffn);
        v >>= 8n;
    }
    return out;
}

export interface RefineContext {
    anchor: Bytes;
    anchorSlot: number;
    stateRoot: Bytes;
    beefyRoot: Bytes;
    lookupAnchor: Bytes;
    lookupAnchorSlot: number;
    lookupAnchorStateRoot: Bytes;
    /** Work packages that must be reported first (sorted, unique). */
    prerequisites: Bytes[];
}

export interface WorkItem {
    service: number;
    codeHash: Bytes;
    refineGasLimit: bigint;
    accumulateGasLimit: bigint;
    exportCount: number;
    payload: Bytes;
    /** Blobs sent alongside the package; the item declares each one's hash and length. */
    extrinsics?: Bytes[];
    // Imports: none yet.
}

export interface WorkPackage {
    authCodeHost: number;
    authorizerCodeHash: Bytes;
    authorizerConfig: Bytes;
    authorization: Bytes;
    context: RefineContext;
    items: WorkItem[];
}

function blob(w: Writer, b: Bytes): void {
    w.raw(natural(b.length)).raw(b);
}

function cmp(a: Bytes, b: Bytes): number {
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
    return 0;
}

export function encodeWorkPackage(p: WorkPackage): Bytes {
    const w = new Writer();
    w.u32(p.authCodeHost).raw(p.authorizerCodeHash);
    const c = p.context;
    w.raw(c.anchor).u32(c.anchorSlot).raw(c.stateRoot).raw(c.beefyRoot).raw(c.lookupAnchor).u32(c.lookupAnchorSlot).raw(c.lookupAnchorStateRoot);
    const prereqs = [...c.prerequisites].sort(cmp);
    w.raw(natural(prereqs.length));
    for (const h of prereqs) w.raw(h);
    blob(w, p.authorization);
    blob(w, p.authorizerConfig);
    w.raw(natural(p.items.length));
    for (const it of p.items) {
        if (it.exportCount > 0xffff) throw new Error('exportCount exceeds u16');
        w.u32(it.service).raw(it.codeHash).u64(it.refineGasLimit).u64(it.accumulateGasLimit).u16(it.exportCount);
        blob(w, it.payload);
        w.raw(natural(0)); // imports
        const xs = it.extrinsics ?? [];
        w.raw(natural(xs.length));
        for (const x of xs) w.raw(hash(x)).u32(x.length);
    }
    return w.finish();
}

/** Decode a GP natural at `at`; returns the value and the bytes consumed. */
export function decodeNatural(b: Uint8Array, at: number): { value: bigint; size: number } {
    const first = b[at]!;
    let l = 0;
    while (l < 8 && first & (0x80 >> l)) l++;
    if (l === 8) {
        let v = 0n;
        for (let i = 8; i >= 1; i--) v = (v << 8n) | BigInt(b[at + i]!);
        return { value: v, size: 9 };
    }
    let low = 0n;
    for (let i = l; i >= 1; i--) low = (low << 8n) | BigInt(b[at + i]!);
    const high = BigInt(first & (0xff >> (l + 1)));
    return { value: (high << BigInt(8 * l)) | low, size: 1 + l };
}

// ---- Envelope: a batch carried in extrinsics (plugport-core/src/envelope.rs) ----

export const ENVELOPE_MAGIC = new TextEncoder().encode('PPX1');

export function encodeEnvelope(extrinsicCount: number, totalLen: number): Bytes {
    return new Writer().raw(ENVELOPE_MAGIC).u32(extrinsicCount).u32(totalLen).finish();
}

/** Split `data` into chunks of at most `size` bytes. */
export function chunk(data: Bytes, size: number): Bytes[] {
    const out: Bytes[] = [];
    for (let at = 0; at < data.length; at += size) out.push(data.subarray(at, at + size));
    return out;
}
