// A mock JAM node speaking JIP-2 over WebSocket. It decodes real work
// packages, enforces the declared export count, and runs the service's
// checks through SimulatedJam.
import { WebSocketServer } from 'ws';
import { type Bytes, Reader, Writer, eq, hash } from '../src/bytes.js';
import { ENVELOPE_MAGIC } from '../src/package.js';
import { type SignedBatch, decodeBatch, segmentCount } from '../src/batch.js';
import { SimulatedJam } from '../src/submitter.js';

const b64 = (b: Bytes) => Buffer.from(b).toString('base64');
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64'));

function readNatural(r: Reader): number {
    const first = r.u8();
    if (first < 128) return first;
    let l = 0;
    while (l < 8 && first & (0x80 >> l)) l++;
    if (l === 8) throw new Error('8-byte natural not needed in tests');
    const bytes = r.take(l);
    let low = 0;
    for (let i = l - 1; i >= 0; i--) low = low * 256 + bytes[i]!;
    const high = first & (0xff >> (l + 1));
    return high * 2 ** (8 * l) + low;
}

export interface DecodedItem {
    service: number;
    codeHash: Bytes;
    exportCount: number;
    payload: Bytes;
    extrinsicSpecs: Array<{ hash: Bytes; len: number }>;
}

export function decodeWorkPackage(pkg: Bytes): { authorizer: Bytes; items: DecodedItem[] } {
    const r = new Reader(pkg);
    r.u32();
    const authorizer = r.array32();
    r.take(32 + 4 + 32 + 32 + 32 + 4 + 32);
    r.take(32 * readNatural(r)); // prerequisites
    r.take(readNatural(r)); // authorization
    r.take(readNatural(r)); // config
    const items: DecodedItem[] = [];
    const n = readNatural(r);
    for (let i = 0; i < n; i++) {
        const service = r.u32();
        const codeHash = r.array32();
        r.take(16);
        const exportCount = r.u8() | (r.u8() << 8);
        const payload = r.take(readNatural(r));
        if (readNatural(r) !== 0) throw new Error('imports not expected');
        const extrinsicSpecs = Array.from({ length: readNatural(r) }, () => ({ hash: r.array32(), len: r.u32() }));
        items.push({ service, codeHash, exportCount, payload, extrinsicSpecs });
    }
    if (r.remaining !== 0) throw new Error('trailing bytes in package');
    return { authorizer, items };
}

export const CODE_HASH = new Uint8Array(32).fill(0xc0);
export const AUTHORIZER = new Uint8Array(32).fill(0xa0);

export class MockNode {
    readonly sim: SimulatedJam;
    private wss: WebSocketServer;
    private slot = 100;
    readonly log: string[] = [];
    /** Drop the next N packages silently, as a congested testnet might. */
    dropNext = 0;
    /** Largest total extrinsic bytes seen in one package. */
    maxExtrinsicBytes = 0;

    constructor(readonly serviceId: number) {
        this.sim = new SimulatedJam(serviceId);
        this.wss = new WebSocketServer({ port: 0 });
        this.wss.on('connection', (ws) => {
            ws.on('message', async (data) => {
                const msg = JSON.parse(String(data));
                try {
                    ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: await this.handle(msg.method, msg.params) }));
                } catch (e) {
                    ws.send(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: 0, message: (e as Error).message } }));
                }
            });
        });
    }

    get url(): string {
        const addr = this.wss.address();
        return `ws://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    }

    close(): Promise<void> {
        for (const c of this.wss.clients) c.terminate();
        return new Promise((r) => this.wss.close(() => r()));
    }

    private block(slot: number) {
        return { header_hash: b64(new Uint8Array(32).fill(slot & 0xff)), slot };
    }

    private async handle(method: string, params: unknown[]): Promise<unknown> {
        switch (method) {
            case 'parameters':
                return { V1: { max_refine_gas: 1_000_000_000, max_accumulate_gas: 10_000_000, max_work_items: 16, max_extrinsics: 128, max_exports: 3072, max_input: 13_791_360 } };
            case 'bestBlock':
            case 'finalizedBlock':
                return this.block(this.slot);
            case 'parent':
                return this.block(this.slot - 1);
            case 'stateRoot':
            case 'beefyRoot':
                return b64(new Uint8Array(32));
            case 'serviceData':
                return params[1] === this.serviceId ? b64(new Writer().u8(0).raw(CODE_HASH).raw(new Uint8Array(40)).finish()) : null;
            case 'serviceValue': {
                const key = unb64(params[2] as string);
                const shard = key.subarray(6);
                const s = this.sim.shardRecord(shard);
                if (!s) return null;
                return b64(new Writer().u64(s.seq).raw(s.root).raw(s.signer).raw(s.lastRecordHash).finish());
            }
            case 'submitWorkPackage': {
                const pkg = decodeWorkPackage(unb64(params[1] as string));
                // Like a guarantor: every declared extrinsic must be supplied and match.
                const supplied = (params[2] as string[]).map(unb64);
                const specs = pkg.items.flatMap((it) => it.extrinsicSpecs);
                if (specs.length !== supplied.length) throw new Error('extrinsic count mismatch');
                specs.forEach((sp, i) => {
                    if (sp.len !== supplied[i]!.length || !eq(sp.hash, hash(supplied[i]!))) throw new Error(`extrinsic ${i} does not match its spec`);
                });
                this.maxExtrinsicBytes = Math.max(this.maxExtrinsicBytes, supplied.reduce((n, x) => n + x.length, 0));
                if (!eq(pkg.authorizer, AUTHORIZER)) throw new Error('unauthorized package');
                if (this.dropNext > 0) {
                    this.dropNext--;
                    this.log.push('dropped');
                    return null;
                }
                // Process "a few slots later", like guarantee + accumulate.
                setTimeout(() => void this.process(pkg.items, supplied), 30);
                return null;
            }
            default:
                throw new Error(`method not found: ${method}`);
        }
    }

    private async process(items: DecodedItem[], extrinsics: Bytes[]): Promise<void> {
        this.slot += 2;
        let next = 0;
        for (const it of items) {
            const mine = extrinsics.slice(next, next + it.extrinsicSpecs.length);
            next += it.extrinsicSpecs.length;
            // What plugport-core's envelope::assemble does in refine.
            let batchBytes = it.payload;
            if (it.payload.length >= 4 && eq(it.payload.subarray(0, 4), ENVELOPE_MAGIC)) {
                const total = new DataView(it.payload.buffer, it.payload.byteOffset + 8, 4).getUint32(0, true);
                batchBytes = new Uint8Array(Buffer.concat(mine));
                if (batchBytes.length !== total) {
                    this.log.push('envelope length mismatch');
                    continue;
                }
            }
            if (it.service !== this.serviceId || !eq(it.codeHash, CODE_HASH)) {
                this.log.push('wrong service or code');
                continue;
            }
            let expected: number;
            try {
                expected = segmentCount(decodeBatch(batchBytes).record.length);
            } catch {
                expected = 0; // refine rejects; nothing exported
            }
            if (expected !== it.exportCount) {
                this.log.push(`bad exports: declared ${it.exportCount}, refine exported ${expected}`);
                continue;
            }
            const res = await this.sim.submit({ payload: batchBytes } as SignedBatch);
            this.log.push(res.status);
        }
    }
}
