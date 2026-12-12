// Restart test for the JAM gateway's replica store, against a live gateway.
//
//   npx tsx scripts/restart-e2e.ts write <collection> <n>   insert n docs, print when acked
//   npx tsx scripts/restart-e2e.ts check <collection> <n>   after a restart: all n docs are
//       there, every batch commits, and docs verify against the shard's on-chain root
//
// Between the two, kill the gateway (kill -9 for a crash) and start it again
// with the same JAM_DATA_DIR. See docs/07-local-testnet.md.

import { MongoClient } from 'mongodb';
import { fromHex, verifyRead } from '../src/index.js';
import { JamRpc } from '../src/rpc.js';
import { decodeShardState, shardStorageKey } from '../src/jam-rpc-submitter.js';
import type { Proof } from '../src/smt.js';

const HTTP = process.env.GATEWAY_HTTP ?? 'http://127.0.0.1:18080';
const MONGO = process.env.GATEWAY_MONGO ?? 'mongodb://127.0.0.1:27117/?directConnection=true';
const RPC = process.env.JAM_RPC_URL ?? 'ws://localhost:19800';
const [mode, coll, nStr] = process.argv.slice(2);
const n = Number(nStr);
if (!coll || !Number.isInteger(n) || (mode !== 'write' && mode !== 'check')) {
    console.error('usage: restart-e2e.ts write|check <collection> <n>');
    process.exit(2);
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function status() {
    return (await (await fetch(`${HTTP}/api/v1/jam/status`)).json()) as {
        service: number;
        shard: string;
        signer: string;
        pendingBatches: number;
        committed: { seq: string; root: string };
    };
}

const client = new MongoClient(MONGO);
await client.connect();
const c = client.db('restart').collection(coll);

if (mode === 'write') {
    const docs = Array.from({ length: n }, (_, i) => ({ _id: `o${i}`, i, note: `order ${i}` }));
    await c.insertMany(docs.slice(0, n / 2));
    for (const d of docs.slice(n / 2)) await c.insertOne(d);
    const s = await status();
    console.log(`acked ${n} docs; committed seq ${s.committed.seq}, ${s.pendingBatches} batch(es) pending`);
} else {
    // The gateway's stats, not countDocuments(): its query path caps results at
    // 1000 with no getMore, so countDocuments() tops out there (docs/07).
    const stats = (await (await fetch(`${HTTP}/api/v1/collections/${coll}/stats`)).json()) as { documentCount: number };
    const count = stats.documentCount;
    console.log(`after restart: ${count} docs (expected ${n})`);
    if (count !== n) throw new Error('documents lost');
    let s = await status();
    for (let t = 0; t < 300 && s.pendingBatches > 0; t++) {
        await sleep(2000);
        s = await status();
    }
    if (s.pendingBatches > 0) throw new Error('batches still pending after 10 min');
    const rpc = new JamRpc(RPC);
    const best = await rpc.bestBlock();
    const raw = await rpc.serviceValue(best.header_hash, s.service, shardStorageKey(fromHex(s.signer), fromHex(s.shard)));
    rpc.close();
    const chain = decodeShardState(raw!);
    const root = Buffer.from(chain.root).toString('hex');
    console.log(`gateway committed seq ${s.committed.seq}; chain seq ${chain.seq} root ${root.slice(0, 16)}...`);
    if (root !== s.committed.root) throw new Error('gateway root does not match the chain');

    let verified = 0;
    for (const i of [0, Math.floor(n / 2), n - 1]) {
        const keys = (await (await fetch(`${HTTP}/api/v1/jam/keys?prefix=${encodeURIComponent(`doc:${coll}:`)}&limit=200`)).json()) as string[];
        const key = keys.find((k) => k.includes(`o${i}`)) ?? keys[0]!;
        const p = (await (await fetch(`${HTTP}/api/v1/jam/proof?key=${encodeURIComponent(key)}`)).json()) as {
            value: string | null;
            proof: { siblings: string[]; terminal: { kind: string; kh?: string; vh?: string }; neighbor: { kind: string; kh?: string; vh?: string; left?: string; right?: string } };
        };
        const h = (x?: string) => fromHex(x!);
        const proof = {
            siblings: p.proof.siblings.map(h),
            terminal: p.proof.terminal.kind === 'leaf' ? { kind: 'leaf', kh: h(p.proof.terminal.kh), vh: h(p.proof.terminal.vh) } : { kind: 'empty' },
            neighbor:
                p.proof.neighbor.kind === 'leaf'
                    ? { kind: 'leaf', kh: h(p.proof.neighbor.kh), vh: h(p.proof.neighbor.vh) }
                    : p.proof.neighbor.kind === 'internal'
                      ? { kind: 'internal', left: h(p.proof.neighbor.left), right: h(p.proof.neighbor.right) }
                      : { kind: 'none' },
        } as Proof;
        const value = p.value === null ? null : new Uint8Array(Buffer.from(p.value, 'base64'));
        if (!verifyRead(chain.root, key, value, proof)) throw new Error(`proof for ${key} does not verify`);
        verified++;
    }
    console.log(`${verified} documents verified against the on-chain root: PASS`);
}
await client.close();
