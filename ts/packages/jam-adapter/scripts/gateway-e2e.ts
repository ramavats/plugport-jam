// Drive a PlugPort gateway (running on the JAM backend) with the real MongoDB
// driver, then check the result against the chain:
//   1. MongoDB wire ops through the gateway
//   2. wait until every batch is committed on JAM
//   3. the gateway's committed root equals the shard root in JAM state
//   4. documents verify by Merkle proof against that on-chain root
//
//   GATEWAY_HTTP=http://127.0.0.1:18080 GATEWAY_MONGO=mongodb://127.0.0.1:27117 npx tsx scripts/gateway-e2e.ts
// The gateway needs JAM_PROOF_API=true (development only).
import { MongoClient } from 'mongodb';
import { fromHex, toHex } from '../src/bytes.js';
import { verifyRead } from '../src/jam-adapter.js';
import { JamRpcSubmitter } from '../src/jam-rpc-submitter.js';
import { JamRpc } from '../src/rpc.js';
import type { Proof } from '../src/smt.js';

const HTTP = process.env.GATEWAY_HTTP ?? 'http://127.0.0.1:18080';
const MONGO = process.env.GATEWAY_MONGO ?? 'mongodb://127.0.0.1:27117/?directConnection=true';

async function get<T>(path: string): Promise<T> {
    const r = await fetch(HTTP + path);
    if (!r.ok) throw new Error(`${path}: HTTP ${r.status} ${await r.text()}`);
    return (await r.json()) as T;
}

type Status = { service: number; shard: string; signer: string; committed: { seq: string; root: string }; pendingBatches: number };

// 1. Wire protocol, through the real MongoDB driver
const client = await MongoClient.connect(MONGO);
const orders = client.db('shop').collection<{ _id: string; customer: string; total: number; status?: string; items?: string[] }>(`orders_${Date.now()}`);
const t0 = Date.now();
await orders.createIndex({ customer: 1 });
await orders.insertOne({ _id: 'o-1', customer: 'alice', total: 42, items: ['book'] });
await orders.insertMany(Array.from({ length: 50 }, (_, i) => ({ _id: `o-bulk-${i}`, customer: `c${i % 5}`, total: i })));
await orders.updateOne({ _id: 'o-1' }, { $set: { total: 45, status: 'paid' } });
await orders.deleteOne({ _id: 'o-bulk-0' });
// countDocuments() runs as an aggregate with $group (gateway support added
// 2026-12-12); find() exercises the scan path too.
const count = await orders.countDocuments({});
if ((await orders.find({}).toArray()).length !== count) throw new Error('find and countDocuments disagree');
const alice = await orders.findOne({ customer: 'alice' });
console.log(`wire ops done in ${Date.now() - t0} ms: ${count} orders, alice total ${alice?.total} (${alice?.status})`);
if (count !== 50 || alice?.total !== 45) throw new Error('unexpected query results');
await client.close();

// 2. Wait for every batch to commit
const t1 = Date.now();
let st = await get<Status>('/api/v1/jam/status');
while (st.pendingBatches > 0 || st.committed.seq === '0') {
    if (Date.now() - t1 > 300_000) throw new Error(`still pending after 5 min: ${JSON.stringify(st)}`);
    await new Promise((r) => setTimeout(r, 3000));
    st = await get<Status>('/api/v1/jam/status');
}
console.log(`all batches committed ${Date.now() - t1} ms after the last write: seq ${st.committed.seq}`);

// 3. Gateway root == on-chain root
const rpc = new JamRpc(process.env.JAM_RPC ?? 'ws://localhost:19800');
const sub = new JamRpcSubmitter({ rpc, serviceId: st.service, authorizerCodeHash: new Uint8Array(32) });
const chain = await sub.readShard(fromHex(st.shard), fromHex(st.signer));
if (!chain || String(chain.seq) !== st.committed.seq || toHex(chain.root) !== st.committed.root) {
    throw new Error(`chain disagrees: ${JSON.stringify(chain && { seq: String(chain.seq), root: toHex(chain.root) })} vs ${JSON.stringify(st.committed)}`);
}
console.log(`JAM state agrees: shard ${st.shard.slice(0, 16)}... seq ${chain.seq} root ${toHex(chain.root).slice(0, 16)}...`);

// 4. Proofs against the on-chain root
type WireProof = {
    value: string | null;
    proof: {
        siblings: string[];
        terminal: { kind: string; kh?: string; vh?: string };
        neighbor: { kind: string; kh?: string; vh?: string; left?: string; right?: string };
    };
};

function toProof(p: WireProof['proof']): Proof {
    return {
        siblings: p.siblings.map(fromHex),
        terminal: p.terminal.kind === 'leaf' ? { kind: 'leaf', kh: fromHex(p.terminal.kh!), vh: fromHex(p.terminal.vh!) } : { kind: 'empty' },
        neighbor:
            p.neighbor.kind === 'leaf'
                ? { kind: 'leaf', kh: fromHex(p.neighbor.kh!), vh: fromHex(p.neighbor.vh!) }
                : p.neighbor.kind === 'internal'
                  ? { kind: 'internal', left: fromHex(p.neighbor.left!), right: fromHex(p.neighbor.right!) }
                  : { kind: 'none' },
    };
}

const keys = await get<string[]>('/api/v1/jam/keys?prefix=doc:&limit=200');
const sample = keys.find((k) => k.endsWith(':o-1'));
if (!sample) throw new Error(`no storage key for o-1 among ${keys.length} doc keys: ${keys.slice(0, 5).join(', ')}`);
const prefix = sample.slice(0, -'o-1'.length);
for (const id of ['o-1', 'o-bulk-7', 'o-bulk-0']) {
    const key = prefix + id;
    const r = await get<WireProof>(`/api/v1/jam/proof?key=${encodeURIComponent(key)}`);
    const value = r.value === null ? null : Buffer.from(r.value, 'base64');
    const ok = verifyRead(chain.root, key, value, toProof(r.proof));
    const shown = value === null ? 'absent (deleted), proven' : value.toString().slice(0, 80);
    console.log(`${ok ? 'VERIFIED' : 'FAILED  '} ${key} → ${shown}`);
    if (!ok) throw new Error(`proof failed for ${key}`);
}
console.log('OK: MongoDB driver → PlugPort gateway → JAM, verified against chain state');
rpc.close();
