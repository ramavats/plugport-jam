// End-to-end against a local PolkaJAM testnet started by scripts/local-testnet.sh.
//
//   npx tsx scripts/e2e-local.ts
//
// Env: JAM_RPC (default from .local/service.json or ws://localhost:19800),
// JAM_SERVICE (default from .local/service.json), JAM_AUTHORIZER (hex code
// hash of the testnet authorizer hosted by service 0; the default is the
// v0.1.29 value used by community tooling and must be confirmed for v0.2.0).
import { existsSync, readFileSync } from 'node:fs';
import { JamAdapter, verifyRead } from '../src/index.js';
import { JamRpcSubmitter } from '../src/jam-rpc-submitter.js';
import { JamRpc } from '../src/rpc.js';
import { fromHex, toHex } from '../src/bytes.js';

const local = new URL('../../../../.local/service.json', import.meta.url);
const cfg = existsSync(local) ? JSON.parse(readFileSync(local, 'utf8')) : {};
const url = process.env.JAM_RPC ?? cfg.rpc ?? 'ws://localhost:19800';
const serviceId = Number(process.env.JAM_SERVICE ?? cfg.serviceId);
if (!Number.isInteger(serviceId)) throw new Error('set JAM_SERVICE or run scripts/local-testnet.sh first');
const authorizer = fromHex(process.env.JAM_AUTHORIZER ?? 'f8d86b97d65319a078e5840f1614c296a5254217794dcc910e72ca174e3c2e86');

const rpc = new JamRpc(url);
const params = await rpc.parameters();
console.log(`connected to ${url}; refine gas ${params.max_refine_gas}, accumulate gas ${params.max_accumulate_gas}`);

const submitter = new JamRpcSubmitter({ rpc, serviceId, authorizerCodeHash: authorizer, log: console.log });
const shardName = `e2e-${Date.now()}`;
const kv = await JamAdapter.open({ serviceId, shardName, signingSeed: crypto.getRandomValues(new Uint8Array(32)), submitter });

const t0 = Date.now();
for (let i = 0; i < 20; i++) await kv.put(`doc:e2e:${i}`, Buffer.from(JSON.stringify({ i, at: new Date().toISOString() })));
await kv.flush();
console.log(`batch 1 (20 puts) committed in ${Date.now() - t0} ms`);

const t1 = Date.now();
await kv.batchWrite([{ key: 'doc:e2e:big', value: Buffer.alloc(12_000, 0x42) }], ['doc:e2e:0']);
await kv.flush();
console.log(`batch 2 (put 12 KB + delete) committed in ${Date.now() - t1} ms`);

const t2 = Date.now();
await kv.batchWrite([0, 1, 2, 3, 4].map((i) => ({ key: `doc:e2e:file${i}`, value: Buffer.alloc(400_000, 0x30 + i) })), []);
await kv.flush();
console.log(`batch 3 (5 x 400 KB in one atomic write, via extrinsics) committed in ${Date.now() - t2} ms`);

const onChain = await submitter.readShard(kv.shard, kv.signer);
if (!onChain || onChain.seq !== 3n || toHex(onChain.root) !== toHex(kv.anchored.root)) {
    throw new Error(`on-chain state does not match: ${JSON.stringify(onChain && { seq: String(onChain.seq), root: toHex(onChain.root) })}`);
}
for (const key of ['doc:e2e:5', 'doc:e2e:big', 'doc:e2e:0', 'doc:e2e:file4']) {
    const r = await kv.getWithProof(key);
    if (!verifyRead(onChain.root, key, r.value, r.proof)) throw new Error(`proof failed for ${key}`);
}
console.log(`OK: shard ${shardName} at seq ${onChain.seq}, root ${toHex(onChain.root)}; proofs verify against chain state`);
rpc.close();
