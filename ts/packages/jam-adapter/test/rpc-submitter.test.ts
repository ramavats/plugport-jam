import { afterEach, describe, expect, it } from 'vitest';
import { eq } from '../src/bytes.js';
import { JamAdapter, verifyRead } from '../src/jam-adapter.js';
import { JamRpcSubmitter } from '../src/jam-rpc-submitter.js';
import { JamRpc } from '../src/rpc.js';
import { AUTHORIZER, MockNode } from './mock-node.js';

const SERVICE = 42;
let node: MockNode;
let rpc: JamRpc;

async function setup() {
    node = new MockNode(SERVICE);
    rpc = new JamRpc(node.url, 5_000);
    const submitter = new JamRpcSubmitter({ rpc, serviceId: SERVICE, authorizerCodeHash: AUTHORIZER, pollMs: 10, commitTimeoutMs: 500 });
    const kv = await JamAdapter.open({ serviceId: SERVICE, shardName: 'users', signingSeed: new Uint8Array(32).fill(7), submitter, batchWindowMs: 10, retryDelayMs: 1 });
    return { kv, submitter };
}

afterEach(async () => {
    rpc?.close();
    await node?.close();
});

describe('JamRpcSubmitter against a JIP-2 node', () => {
    it('commits batches through real work packages', async () => {
        const { kv, submitter } = await setup();
        for (let i = 0; i < 10; i++) await kv.put(`doc:users:${i}`, Buffer.from(JSON.stringify({ i, pad: 'x'.repeat(500) })));
        await kv.flush();
        await kv.put('doc:users:big', Buffer.alloc(9000, 0x41)); // several DA segments
        await kv.flush();

        expect(node.log).toEqual(['committed', 'committed']);
        const onChain = await submitter.readShard(kv.shard, kv.signer);
        expect(onChain?.seq).toBe(2n);
        expect(eq(onChain!.root, kv.anchored.root)).toBe(true);

        const read = await kv.getWithProof('doc:users:big');
        expect(verifyRead(onChain!.root, 'doc:users:big', read.value, read.proof)).toBe(true);
    });

    it('sends large batches through extrinsics', async () => {
        const { kv, submitter } = await setup();
        // Five 500 KB documents in one atomic write: ~2.5 MB, far past the 200 KiB package cap.
        await kv.batchWrite(
            [0, 1, 2, 3, 4].map((i) => ({ key: `doc:files:${i}`, value: Buffer.alloc(500_000, i) })),
            [],
        );
        await kv.flush();
        expect(node.log).toEqual(['committed']);
        expect(node.maxExtrinsicBytes).toBeGreaterThan(2_500_000);
        const onChain = await submitter.readShard(kv.shard, kv.signer);
        const read = await kv.getWithProof('doc:files:3');
        expect(verifyRead(onChain!.root, 'doc:files:3', read.value, read.proof)).toBe(true);
    });

    it('resubmits when a package is dropped', async () => {
        const { kv } = await setup();
        node.dropNext = 1;
        await kv.put('k', Buffer.from('v'));
        await kv.flush();
        expect(node.log).toEqual(['dropped', 'committed']);
    });

    it('reports a batch as rejected when another writer owns the seq', async () => {
        const { kv } = await setup();
        // Another gateway with the same key (a second instance) takes seq 1 first.
        const otherSubmitter = new JamRpcSubmitter({ rpc, serviceId: SERVICE, authorizerCodeHash: AUTHORIZER, pollMs: 10, commitTimeoutMs: 500 });
        const other = await JamAdapter.open({ serviceId: SERVICE, shardName: 'users', signingSeed: new Uint8Array(32).fill(7), submitter: otherSubmitter, batchWindowMs: 5 });
        await other.put('x', Buffer.from('1'));
        await other.flush();
        await kv.put('y', Buffer.from('2'));
        await expect(kv.flush()).rejects.toThrow(/different record/);
    });
});
