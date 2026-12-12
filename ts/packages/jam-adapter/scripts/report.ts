// Print the refine result for our service in a work report.
//   npx tsx scripts/report.ts <report_hash_base64>
import { readFileSync } from 'node:fs';
import { JamRpc, unb64 } from '../src/rpc.js';
import { decodeOutput } from './decode-output.js';

const cfg = JSON.parse(readFileSync(new URL('../../../../.local/service.json', import.meta.url), 'utf8'));
const rpc = new JamRpc(cfg.rpc);
const best = await rpc.bestBlock();
const codeHash = Buffer.from((await rpc.serviceData(best.header_hash, cfg.serviceId))!.slice(1, 33));
const report = Buffer.from(unb64(await rpc.call<string>('workReport', process.argv[2])));
const sid = Buffer.alloc(4);
sid.writeUInt32LE(cfg.serviceId);
const at = report.indexOf(Buffer.concat([sid, codeHash]));
if (at < 0) throw new Error('no digest for our service in this report');
// service (4) + code hash (32) + payload hash (32) + accumulate gas (8)
const r = at + 4 + 32 + 32 + 8;
const tag = report[r]!;
const names = ['Ok', 'OutOfGas', 'Panic', 'BadExports', 'OutputOversize', 'BadCode', 'CodeOversize'];
console.log(`refine result: ${names[tag] ?? tag}`);
if (tag === 0) {
    const len = report[r + 1]!; // outputs here are < 128 bytes or start with a natural we can read simply
    const out = len < 128 ? report.subarray(r + 2, r + 2 + len) : report.subarray(r + 3, r + 3 + (((len & 0x3f) << 8) | report[r + 2]!));
    console.log(decodeOutput(out));
}
rpc.close();
