// Drive accumulate through the cases that matter, against a plugport-kv
// build with the `gas-log` feature, then read the gas it logged:
//   cargo jam-build -p plugport-service --out-dir <dir> -- --features gas-log
//   (deploy it with jamt create-service; keep the normal service for real use)
//   SERVICE_ID=<id> npx tsx scripts/measure-acc-gas.ts
//   grep plugport-gas .local/testnet.log
import { signBatch } from '../src/batch.js';
import { fromHex, hash, shardId, utf8 } from '../src/bytes.js';
import { JamAdapter } from '../src/jam-adapter.js';
import { JamRpcSubmitter } from '../src/jam-rpc-submitter.js';
import { JamRpc } from '../src/rpc.js';
import { SparseMerkleTree } from '../src/smt.js';

const serviceId = Number(process.env.SERVICE_ID);
if (!Number.isInteger(serviceId)) throw new Error('set SERVICE_ID');
const rpc = new JamRpc(process.env.JAM_RPC ?? 'ws://localhost:19800');
const authorizerCodeHash = fromHex('f8d86b97d65319a078e5840f1614c296a5254217794dcc910e72ca174e3c2e86');
const submitter = (core = 0) => new JamRpcSubmitter({ rpc, serviceId, authorizerCodeHash, core });
const seed = () => crypto.getRandomValues(new Uint8Array(32));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const t0 = Date.now();

/** Submit without the submitter's state checks, which would refuse case 5 locally. */
async function sendRaw(batch: ReturnType<typeof signBatch>): Promise<void> {
    const { pkg, extrinsics } = await submitter().buildPackage(batch);
    await rpc.submitWorkPackage(0, pkg, extrinsics);
    await sleep(30_000);
}
const mark = (label: string) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s] ${label}`);

// 1-3: claim, update, large batch on one shard
const kv = await JamAdapter.open({ serviceId, shardName: `acc-${Date.now()}`, signingSeed: seed(), submitter: submitter(), batchWindowMs: 10 });
await kv.put('doc:1', utf8('{"a":1}'));
await kv.flush();
mark('1. claim: first batch on a new shard committed');
await kv.put('doc:2', utf8('{"a":2}'));
await kv.flush();
mark('2. update: second small batch committed');
await kv.batchWrite(Array.from({ length: 1000 }, (_, i) => ({ key: `doc:big:${i}`, value: utf8(`{"i":${i}}`) })), []);
await kv.flush();
mark('3. large: 1000-op batch committed');

// 4: refine rejects (claimed root is wrong), so accumulate sees a rejection output
{
    const key = utf8('doc:x');
    const proof = SparseMerkleTree.empty().prove(hash(key));
    const batch = signBatch(seed(), { serviceId, shard: shardId(`rej-${Date.now()}`), seq: 1n, prevRoot: new Uint8Array(32), newRoot: new Uint8Array(32).fill(7) }, [{ op: 'put', key, value: utf8('x') }], [proof]);
    await sendRaw(batch);
    mark('4. refine reject: sent, waited 30 s (state never changes)');
}

// 5: accumulate rejects a stale batch (seq 1 again on the shard from 1-3)
{
    const key = utf8('doc:stale');
    const proof = SparseMerkleTree.empty().prove(hash(key));
    const tree = SparseMerkleTree.empty().put(hash(key), hash(utf8('s')));
    const batch = signBatch(seed(), { serviceId, shard: kv.shard, seq: 1n, prevRoot: new Uint8Array(32), newRoot: tree.root }, [{ op: 'put', key, value: utf8('s') }], [proof]);
    await sendRaw(batch);
    mark('5. stale seq: sent, waited 30 s (accumulate refuses it)');
}

// 6: two shards in the same block, one package per core
{
    const a = await JamAdapter.open({ serviceId, shardName: `pairA-${Date.now()}`, signingSeed: seed(), submitter: submitter(0), batchWindowMs: 10 });
    const b = await JamAdapter.open({ serviceId, shardName: `pairB-${Date.now()}`, signingSeed: seed(), submitter: submitter(1), batchWindowMs: 10 });
    await Promise.all([a.put('k', utf8('a')), b.put('k', utf8('b'))]);
    await Promise.all([a.flush(), b.flush()]);
    mark('6. pair: two shards committed (same block if the log shows items=2)');
    await a.close();
    await b.close();
}

await kv.close();
rpc.close();
await sleep(100);
