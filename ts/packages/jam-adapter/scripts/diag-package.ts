// Diagnostic: submit one signed batch and follow its work package with
// workPackageStatus until it is reported, fails, or times out.
//   npx tsx scripts/diag-package.ts
import { readFileSync } from 'node:fs';
import { signBatch } from '../src/batch.js';
import { fromHex, hash, shardId, toHex, utf8 } from '../src/bytes.js';
import { JamRpcSubmitter } from '../src/jam-rpc-submitter.js';
import { JamRpc, b64, unb64 } from '../src/rpc.js';
import { SparseMerkleTree } from '../src/smt.js';

const cfg = JSON.parse(readFileSync(new URL('../../../../.local/service.json', import.meta.url), 'utf8'));
const rpc = new JamRpc(cfg.rpc);
const sub = new JamRpcSubmitter({ rpc, serviceId: cfg.serviceId, authorizerCodeHash: fromHex(process.env.JAM_AUTHORIZER ?? 'f8d86b97d65319a078e5840f1614c296a5254217794dcc910e72ca174e3c2e86') });

const key = utf8('diag:1');
const value = utf8('hello');
let tree = SparseMerkleTree.empty();
const proof = tree.prove(hash(key));
tree = tree.put(hash(key), hash(value));
const batch = signBatch(crypto.getRandomValues(new Uint8Array(32)), { serviceId: cfg.serviceId, shard: shardId(`diag-${Date.now()}`), seq: 1n, prevRoot: new Uint8Array(32), newRoot: tree.root }, [{ op: 'put', key, value }], [proof]);

const { pkg, extrinsics } = await sub.buildPackage(batch);
const pkgHash = hash(pkg);
const anchor = pkg.subarray(36, 68);
console.log(`package ${toHex(pkgHash)} (${pkg.length} bytes), exports ${batch.segmentCount}`);
await rpc.submitWorkPackage(0, pkg, extrinsics);
for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 3000));
    const best = await rpc.bestBlock();
    try {
        const st = await rpc.call('workPackageStatus', best.header_hash, b64(pkgHash), b64(anchor));
        console.log(`slot ${best.slot}: ${JSON.stringify(st)}`);
        if (st && typeof st === 'object' && 'Reported' in st) {
            const reportHash = (st as { Reported: { report_hash: string } }).Reported.report_hash;
            const report = unb64(await rpc.call<string>('workReport', reportHash));
            const hex = toHex(report);
            // WorkDigest: service u32, code hash, payload hash, accumulate gas, then the refine result.
            const at = hex.indexOf(toHex(new Uint8Array(new Uint32Array([cfg.serviceId]).buffer)) + toHex(pkg.subarray(pkg.length - batch.payload.length - 2 - 2 - 16 - 32, pkg.length - batch.payload.length - 2 - 2 - 16)));
            console.log(`work report (${report.length} bytes): ${hex}`);
            console.log(at >= 0 ? `digest at byte ${at / 2}: ${hex.slice(at, at + 2 * 200)}` : 'digest not found by code hash');
            break;
        }
        if (st && typeof st === 'object' && 'Failed' in st) break;
    } catch (e) {
        console.log(`slot ${best.slot}: ${(e as Error).message}`);
    }
}
const s = await sub.readShard(batch.header.shard, batch.header.signer);
console.log('shard state:', s ? { seq: String(s.seq), root: toHex(s.root) } : null);
rpc.close();
