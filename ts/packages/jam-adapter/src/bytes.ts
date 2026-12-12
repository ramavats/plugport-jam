// Hashing and fixed-width little-endian encoding. Mirrors plugport-core's
// hash.rs and codec.rs; see docs/03-data-formats.md.

import { blake2b } from '@noble/hashes/blake2b';

export type Bytes = Uint8Array;

export const ZERO: Bytes = new Uint8Array(32);
export const SHARD_DOMAIN = utf8('plugport/shard/v1');
export const BATCH_DOMAIN = utf8('plugport/batch/v1');

export function utf8(s: string): Bytes {
    return new TextEncoder().encode(s);
}

export function hashParts(...parts: Bytes[]): Bytes {
    const h = blake2b.create({ dkLen: 32 });
    for (const p of parts) h.update(p);
    return h.digest();
}

export function hash(data: Bytes): Bytes {
    return hashParts(data);
}

export function shardId(name: string): Bytes {
    return hashParts(SHARD_DOMAIN, utf8(name));
}

export function eq(a: Bytes, b: Bytes): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}

export function isZero(a: Bytes): boolean {
    for (const b of a) if (b !== 0) return false;
    return true;
}

export function toHex(b: Bytes): string {
    return Buffer.from(b).toString('hex');
}

export function fromHex(s: string): Bytes {
    return new Uint8Array(Buffer.from(s, 'hex'));
}

export class Writer {
    private chunks: Bytes[] = [];
    private size = 0;

    raw(b: Bytes): this {
        this.chunks.push(b);
        this.size += b.length;
        return this;
    }

    u8(v: number): this {
        return this.raw(Uint8Array.of(v));
    }

    u16(v: number): this {
        const b = new Uint8Array(2);
        new DataView(b.buffer).setUint16(0, v, true);
        return this.raw(b);
    }

    u32(v: number): this {
        const b = new Uint8Array(4);
        new DataView(b.buffer).setUint32(0, v, true);
        return this.raw(b);
    }

    u64(v: bigint): this {
        const b = new Uint8Array(8);
        new DataView(b.buffer).setBigUint64(0, v, true);
        return this.raw(b);
    }

    bytes(b: Bytes): this {
        return this.u32(b.length).raw(b);
    }

    finish(): Bytes {
        const out = new Uint8Array(this.size);
        let at = 0;
        for (const c of this.chunks) {
            out.set(c, at);
            at += c.length;
        }
        return out;
    }
}

export class Reader {
    private pos = 0;
    private view: DataView;

    constructor(private buf: Bytes) {
        this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    }

    get remaining(): number {
        return this.buf.length - this.pos;
    }

    take(n: number): Bytes {
        if (this.remaining < n) throw new Error('decode: truncated');
        const out = this.buf.subarray(this.pos, this.pos + n);
        this.pos += n;
        return out;
    }

    u8(): number {
        return this.take(1)[0]!;
    }

    u32(): number {
        const v = this.view.getUint32(this.pos, true);
        this.take(4);
        return v;
    }

    u64(): bigint {
        const v = this.view.getBigUint64(this.pos, true);
        this.take(8);
        return v;
    }

    array32(): Bytes {
        return this.take(32);
    }
}
