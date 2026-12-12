import { toHex } from '../src/bytes.js';
const REJECT = ['accepted', 'malformed', 'wrong service', 'bad signature', 'invalid proof', 'root mismatch', 'limit exceeded', 'export failed'];
export function decodeOutput(out: Uint8Array): string {
    if (out[1] !== 0) return `refine rejected the batch: ${REJECT[out[1]!] ?? out[1]}`;
    return `accepted: shard ${toHex(out.subarray(2, 34)).slice(0, 16)}..., seq ${new DataView(out.buffer, out.byteOffset + 34, 8).getBigUint64(0, true)}`;
}
