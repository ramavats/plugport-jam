// Measure refine gas on the local testnet for batches of different shapes.
//   npx tsx scripts/measure-gas.ts
import { readFileSync } from 'node:fs';
import { type BatchOp, signBatch } from '../src/batch.js';
import { fromHex, hash, shardId, utf8 } from '../src/bytes.js';
import { JamRpcSubmitter } from '../src/jam-rpc-submitter.js';
import { decodeNatural } from '../src/package.js';
import { JamRpc, b64, unb64 } from '../src/rpc.js';
import { type Proof, SparseMerkleTree } from '../src/smt.js';

const cfg = JSON.parse(readFileSync(new URL('../../../../.local/service.json', import.meta.url), 'utf8'));
const rpc = new JamRpc(cfg.rpc);
const sub = new JamRpcSubmitter({ rpc, serviceId: cfg.serviceId, authorizerCodeHash: fromHex('f8d86b97d65319a078e5840f1614c296a5254217794dcc910e72ca174e3c2e86') });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function measure(label: string, puts: Array<[string, Uint8Array]>): Promise<{ gas: bigint; payload: number }> {
    let tree = SparseMerkleTree.empty();
    const ops: BatchOp[] = [];
    const proofs: Proof[] = [];
    for (const [k, v] of puts) {
        const key = utf8(k);
        proofs.push(tree.prove(hash(key)));
        tree = tree.put(hash(key), hash(v));
        ops.push({ op: 'put', key, value: v });
    }
    const batch = signBatch(crypto.getRandomValues(new Uint8Array(32)), { serviceId: cfg.serviceId, shard: shardId(`gas-${label}-${Date.now()}`), seq: 1n, prevRoot: new Uint8Array(32), newRoot: tree.root }, ops, proofs);
    const { pkg, extrinsics } = await sub.buildPackage(batch);
    await rpc.submitWorkPackage(0, pkg, extrinsics);
    const anchor = pkg.subarray(36, 68);
    for (let i = 0; i < 40; i++) {
        await sleep(2000);
        const best = await rpc.bestBlock();
        const st = await rpc.call<Record<string, { report_hash: string }> | null>('workPackageStatus', best.header_hash, b64(hash(pkg)), b64(anchor)).catch(() => null);
        if (st && 'Failed' in st) throw new Error(`${label}: package failed ${JSON.stringify(st)}`);
        if (!st || !('Reported' in st)) continue;
        const report = Buffer.from(unb64(await rpc.call<string>('workReport', st.Reported!.report_hash)));
        const sid = Buffer.alloc(4);
        sid.writeUInt32LE(cfg.serviceId);
        const codeHash = Buffer.from((await rpc.serviceData(best.header_hash, cfg.serviceId))!.slice(1, 33));
        let r = report.indexOf(Buffer.concat([sid, codeHash]));
        if (r < 0) throw new Error(`${label}: no digest for our service`);
        r += 4 + 32 + 32 + 8;
        if (report[r] !== 0) throw new Error(`${label}: refine error ${report[r]}`);
        const out = decodeNatural(report, r + 1);
        const status = report[r + 1 + out.size + 1];
        if (status !== 0) {
            console.log(`${label.padEnd(10)} refine rejected the batch with code ${status} (6 = limit exceeded), as the work report shows`);
            return { gas: -1n, payload: batch.payload.length };
        }
        const gas = decodeNatural(report, r + 1 + out.size + Number(out.value)).value;
        return { gas, payload: batch.payload.length };
    }
    throw new Error(`${label}: not reported in time`);
}

const small = (n: number) => Array.from({ length: n }, (_, i) => [`doc:gas:${i}`, utf8(JSON.stringify({ i, name: 'user'.padEnd(40, '.') }))] as [string, Uint8Array]);
const cases: Array<[string, Array<[string, Uint8Array]>]> = [
    ['1-small', small(1)],
    ['10-small', small(10)],
    ['100-small', small(100)],
    ['300-small', small(300)],
    ['1x100KB', [['doc:gas:big', new Uint8Array(100_000).fill(7)]]],
    ['1000-small', small(1000)],
    ['1x1MB', [['doc:gas:huge', new Uint8Array(1_000_000).fill(9)]]],
    ['1x2MB-over-limit', [['doc:gas:over', new Uint8Array(2_000_000).fill(9)]]],
];
const rows: Array<{ label: string; ops: number; payload: number; gas: bigint }> = [];
for (const [label, puts] of cases) {
    const { gas, payload } = await measure(label, puts);
    rows.push({ label, ops: puts.length, payload, gas });
    if (gas < 0n) continue;
    console.log(`${label.padEnd(10)} ops ${String(puts.length).padStart(4)}  payload ${String(payload).padStart(7)} B  refine gas ${gas.toLocaleString()}`);
}
const base = rows[0]!.gas;
const perOp = (rows[3]!.gas - rows[1]!.gas) / BigInt(rows[3]!.ops - rows[1]!.ops);
const perByte = (rows[6]!.gas - base) / 1_000_000n;
console.log(`\nfixed cost ~${base.toLocaleString()} gas; ~${perOp.toLocaleString()} gas per small put (300 vs 10); ~${perByte.toLocaleString()} gas per value byte`);
const params = await rpc.parameters();
console.log(`refine budget ${Number(params.max_refine_gas).toLocaleString()} gas per item → ~${(BigInt(params.max_refine_gas) / perOp).toLocaleString()} small puts at this tree size`);
rpc.close();
