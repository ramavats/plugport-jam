import { describe, expect, it } from 'vitest';
import { eq } from '../src/bytes.js';
import { AdapterHaltedError, JamAdapter, verifyRead } from '../src/jam-adapter.js';
import { SimulatedJam } from '../src/submitter.js';

const SERVICE = 42;
const seed = (n: number) => new Uint8Array(32).fill(n);

async function setup(opts: Partial<Parameters<typeof JamAdapter.open>[0]> = {}) {
    const jam = (opts.submitter as SimulatedJam) ?? new SimulatedJam(SERVICE);
    const kv = await JamAdapter.open({
        serviceId: SERVICE,
        shardName: 'users',
        signingSeed: seed(7),
        submitter: jam,
        batchWindowMs: 20,
        retryDelayMs: 1,
        ...opts,
    });
    return { jam, kv };
}

const b = (s: string) => Buffer.from(s);

describe('JamAdapter', () => {
    it('behaves like a sorted KV store', async () => {
        const { kv } = await setup();
        await kv.put('doc:users:2', b('bob'));
        await kv.put('doc:users:1', b('alice'));
        await kv.put('doc:orders:1', b('o1'));
        expect((await kv.get('doc:users:1'))?.toString()).toBe('alice');
        expect((await kv.scan({ prefix: 'doc:users:' })).map((e) => e.key)).toEqual(['doc:users:1', 'doc:users:2']);
        expect((await kv.scan({ prefix: 'doc:users:', reverse: true, limit: 1 })).map((e) => e.key)).toEqual(['doc:users:2']);
        expect(await kv.count('doc:')).toBe(3);
        expect(await kv.delete('doc:users:2')).toBe(true);
        expect(await kv.delete('doc:users:2')).toBe(false);
        expect(await kv.has('doc:users:2')).toBe(false);
        await kv.close();
    });

    it('commits batches in order and its root matches the chain', async () => {
        const { jam, kv } = await setup();
        for (let i = 0; i < 25; i++) await kv.put(`doc:users:${i}`, b(JSON.stringify({ i })));
        await kv.flush();
        await kv.batchWrite([{ key: 'idx:users:i:n5\x1f5', value: b('') }], ['doc:users:3']);
        await kv.flush();
        const chain = await jam.shardState(kv.shard, kv.signer);
        expect(chain?.seq).toBe(2n);
        expect(eq(chain!.root, kv.anchored.root)).toBe(true);
        expect(kv.pendingBatches).toBe(0);
    });

    it('serves reads that verify against the on-chain root', async () => {
        const { jam, kv } = await setup();
        await kv.put('doc:users:1', b('alice'));
        await kv.flush();
        const root = (await jam.shardState(kv.shard, kv.signer))!.root;

        const present = await kv.getWithProof('doc:users:1');
        expect(present.pending).toBe(false);
        expect(verifyRead(root, 'doc:users:1', present.value, present.proof)).toBe(true);
        expect(verifyRead(root, 'doc:users:1', b('mallory'), present.proof)).toBe(false);

        const absent = await kv.getWithProof('doc:users:404');
        expect(absent.value).toBeNull();
        expect(verifyRead(root, 'doc:users:404', null, absent.proof)).toBe(true);

        // A newer write is visible locally but marked pending until it commits.
        await kv.put('doc:users:1', b('alicia'));
        expect((await kv.getWithProof('doc:users:1')).pending).toBe(true);
        await kv.flush();
        expect((await kv.getWithProof('doc:users:1')).pending).toBe(false);
    });

    it('anchored mode resolves only after commit', async () => {
        const { jam, kv } = await setup({ ack: 'anchored' });
        await kv.put('k', b('v'));
        expect((await jam.shardState(kv.shard, kv.signer))?.seq).toBe(1n);
    });

    it('resubmits a batch that did not land', async () => {
        const { jam, kv } = await setup();
        jam.failNext = 2;
        await kv.put('k', b('v'));
        await kv.flush();
        expect((await jam.shardState(kv.shard, kv.signer))?.seq).toBe(1n);
    });

    it('keeps one batchWrite in a single batch', async () => {
        const { jam, kv } = await setup({ maxOpsPerBatch: 10 });
        for (let i = 0; i < 8; i++) await kv.put(`a${i}`, b('x'));
        // 8 + 5 > 10, so the open batch is sealed first and these 5 go together.
        await kv.batchWrite([0, 1, 2, 3, 4].map((i) => ({ key: `b${i}`, value: b('y') })), []);
        await kv.flush();
        expect((await jam.shardState(kv.shard, kv.signer))?.seq).toBe(2n);
        await expect(kv.batchWrite(Array.from({ length: 11 }, (_, i) => ({ key: `c${i}`, value: b('z') })), [])).rejects.toThrow(/batch limit/);
        // Default op limit is 1024 per batch.
        const dflt = await JamAdapter.open({ serviceId: SERVICE, shardName: 'd', signingSeed: seed(7), submitter: jam, batchWindowMs: 5 });
        await expect(dflt.batchWrite(Array.from({ length: 1025 }, (_, i) => ({ key: `e${i}`, value: b('z') })), [])).rejects.toThrow(/1024-op/);
        expect(await kv.has('c0')).toBe(false);
    });

    it('halts when the chain refuses a batch', async () => {
        const jam = new SimulatedJam(SERVICE);
        // Two gateways with the same key both see the shard as new when they open.
        const late = await JamAdapter.open({ serviceId: SERVICE, shardName: 'users', signingSeed: seed(7), submitter: jam, batchWindowMs: 5 });
        const twin = await JamAdapter.open({ serviceId: SERVICE, shardName: 'users', signingSeed: seed(7), submitter: jam, batchWindowMs: 5 });
        await twin.put('x', b('1'));
        await twin.flush();

        await late.put('y', b('2'));
        await expect(late.flush()).rejects.toThrow(AdapterHaltedError);
        await expect(late.put('z', b('3'))).rejects.toThrow(AdapterHaltedError);
    });

    it("can't be blocked by another key claiming the same shard name", async () => {
        const jam = new SimulatedJam(SERVICE);
        const squatter = await JamAdapter.open({ serviceId: SERVICE, shardName: 'users', signingSeed: seed(9), submitter: jam, batchWindowMs: 5 });
        await squatter.put('x', b('pwned'));
        await squatter.flush();
        const owner = await JamAdapter.open({ serviceId: SERVICE, shardName: 'users', signingSeed: seed(7), submitter: jam, batchWindowMs: 5 });
        expect(owner.anchored.seq).toBe(0n);
        await owner.put('x', b('mine'));
        await owner.flush();
        expect((await jam.shardState(owner.shard, owner.signer))!.seq).toBe(1n);
        expect(eq((await jam.shardState(owner.shard, owner.signer))!.root, owner.anchored.root)).toBe(true);
    });
});

describe('JamAdapter payload budget', () => {
    it('splits batches by size and refuses one write larger than a batch', async () => {
        const jam = new SimulatedJam(SERVICE);
        const kv = await JamAdapter.open({ serviceId: SERVICE, shardName: 's', signingSeed: seed(7), submitter: jam, batchWindowMs: 5, maxPayloadBytes: 20_000 });
        for (let i = 0; i < 6; i++) await kv.put(`doc:${i}`, Buffer.alloc(5_000, 1));
        await kv.flush();
        // ~6.7 KB budget per write, 20 KB per batch: two writes per batch.
        expect((await jam.shardState(kv.shard, kv.signer))?.seq).toBe(3n);
        await expect(kv.put('huge', Buffer.alloc(30_000))).rejects.toThrow(/one batch holds/);
    });
});

describe('JamAdapter gas budget', () => {
    it('closes batches on estimated refine gas', async () => {
        const jam = new SimulatedJam(SERVICE);
        const kv = await JamAdapter.open({ serviceId: SERVICE, shardName: 'g', signingSeed: seed(7), submitter: jam, batchWindowMs: 5, maxRefineGas: 60_000_000 });
        // 5M fixed per batch + ~22.7M per 100 KB put (0.65M + 220 gas/byte): two fit in 60M.
        for (let i = 0; i < 4; i++) await kv.put(`doc:${i}`, Buffer.alloc(100_000, 1));
        await kv.flush();
        expect((await jam.shardState(kv.shard, kv.signer))?.seq).toBe(2n);
        await expect(kv.put('huge', Buffer.alloc(300_000))).rejects.toThrow(/refine gas/);
    });
});
