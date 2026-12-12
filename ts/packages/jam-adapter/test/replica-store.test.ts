import { appendFile, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { eq } from '../src/bytes.js';
import type { SignedBatch } from '../src/batch.js';
import { JamAdapter, type JamAdapterOptions, ReplicaRecoveryError, verifyRead } from '../src/jam-adapter.js';
import { SimulatedJam, type Submitter } from '../src/submitter.js';

const SERVICE = 42;
const seed = (n: number) => new Uint8Array(32).fill(n);
const b = (s: string) => Buffer.from(s);
const tmp = () => mkdtemp(join(tmpdir(), 'pp-replica-'));

/**
 * Stands in for a gateway that dies: submissions never come back. With
 * `land`, they reach the chain first, as if the process died after the
 * package was accumulated but before it saw the result.
 */
function dyingSubmitter(jam: SimulatedJam, land: boolean): Submitter {
    return {
        shardState: (s, k) => jam.shardState(s, k),
        submit: async (batch: SignedBatch) => {
            if (land) await jam.submit(batch);
            return new Promise(() => {});
        },
    };
}

function opts(dataDir: string, submitter: Submitter, more: Partial<JamAdapterOptions> = {}): JamAdapterOptions {
    return { serviceId: SERVICE, shardName: 'users', signingSeed: seed(7), submitter, batchWindowMs: 10, retryDelayMs: 1, dataDir, ...more };
}

async function dump(kv: JamAdapter) {
    return (await kv.scan({})).map((e) => `${e.key}=${Buffer.from(e.value).toString()}`);
}

describe('replica store', () => {
    it('reopens a shard after a clean close', async () => {
        const dir = await tmp();
        const jam = new SimulatedJam(SERVICE);
        const kv = await JamAdapter.open(opts(dir, jam));
        for (let i = 0; i < 10; i++) await kv.put(`doc:${i}`, b(`v${i}`));
        await kv.flush();
        await kv.batchWrite([{ key: 'doc:3', value: b('three') }], ['doc:4']);
        await kv.close();
        const before = await dump(kv);

        const seq = (await jam.shardState(kv.shard, kv.signer))!.seq;
        const again = await JamAdapter.open(opts(dir, jam));
        expect(await dump(again)).toEqual(before);
        expect(again.anchored.seq).toBe(seq);
        expect(eq(again.anchored.root, (await jam.shardState(again.shard, again.signer))!.root)).toBe(true);
        // After close the WAL holds only its header: everything is in the snapshot.
        expect((await stat(join(dir, `wal-${seq}.log`))).size).toBeLessThan(64);

        await again.put('doc:new', b('x'));
        await again.flush();
        expect((await jam.shardState(again.shard, again.signer))!.seq).toBe(seq + 1n);
        const proof = await again.getWithProof('doc:3');
        expect(verifyRead((await jam.shardState(again.shard, again.signer))!.root, 'doc:3', b('three'), proof.proof)).toBe(true);
    });

    it('resubmits sealed batches and the open batch after a crash', async () => {
        const dir = await tmp();
        const jam = new SimulatedJam(SERVICE);
        const crashed = await JamAdapter.open(opts(dir, dyingSubmitter(jam, false), { batchWindowMs: 60_000 }));
        await crashed.put('a', b('1'));
        await crashed.put('b', b('2'));
        void crashed.flush(); // seals batch 1; its submission never returns
        await crashed.batchWrite([{ key: 'c', value: b('3') }], ['a']); // open batch, never sealed
        expect(await jam.shardState(crashed.shard, crashed.signer)).toBeNull();

        const kv = await JamAdapter.open(opts(dir, jam));
        expect(await dump(kv)).toEqual(['b=2', 'c=3']);
        await kv.flush();
        const chain = (await jam.shardState(kv.shard, kv.signer))!;
        expect(chain.seq).toBe(2n);
        expect(eq(chain.root, kv.anchored.root)).toBe(true);
    });

    it('picks up a batch that landed after the gateway lost track of it', async () => {
        const dir = await tmp();
        const jam = new SimulatedJam(SERVICE);
        const crashed = await JamAdapter.open(opts(dir, dyingSubmitter(jam, true), { batchWindowMs: 60_000 }));
        await crashed.put('a', b('1'));
        void crashed.flush();
        await new Promise((r) => setTimeout(r, 20));
        expect((await jam.shardState(crashed.shard, crashed.signer))!.seq).toBe(1n);

        const kv = await JamAdapter.open(opts(dir, jam));
        expect(kv.anchored.seq).toBe(1n);
        expect(kv.pendingBatches).toBe(0);
        await kv.put('b', b('2'));
        await kv.flush();
        expect((await jam.shardState(kv.shard, kv.signer))!.seq).toBe(2n);
    });

    it('checkpoints as batches commit and keeps the WAL short', async () => {
        const dir = await tmp();
        const jam = new SimulatedJam(SERVICE);
        const kv = await JamAdapter.open(opts(dir, jam, { checkpointEveryBatches: 2 }));
        for (let i = 0; i < 7; i++) {
            await kv.put(`k${i}`, b(String(i)));
            await kv.flush();
        }
        await new Promise((r) => setTimeout(r, 20));
        const files = await readdir(dir);
        expect(files).toContain('snapshot');
        expect(files.filter((f) => f.startsWith('wal-'))).toEqual(['wal-6.log']);
        // Reopen without a clean close: snapshot at 6 plus batch 7 from the WAL.
        const again = await JamAdapter.open(opts(dir, jam));
        expect(again.anchored.seq).toBe(7n);
        expect(await again.count()).toBe(7);
    });

    it('replays a write that spread over several batches', async () => {
        const dir = await tmp();
        const jam = new SimulatedJam(SERVICE);
        const crashed = await JamAdapter.open(opts(dir, dyingSubmitter(jam, false), { batchWindowMs: 60_000, maxOpsPerBatch: 4 }));
        await crashed.put('first', b('0'));
        await crashed.batchWrite(Array.from({ length: 10 }, (_, i) => ({ key: `k${i}`, value: b(String(i)) })), ['first']);
        const before = await dump(crashed);
        const kv = await JamAdapter.open(opts(dir, jam, { maxOpsPerBatch: 4 }));
        expect(await dump(kv)).toEqual(before);
        await kv.flush();
        const chain = (await jam.shardState(kv.shard, kv.signer))!;
        expect(eq(chain.root, kv.anchored.root)).toBe(true);
        expect(chain.seq).toBe(3n);
    });

    it('drops a torn record at the end of the WAL', async () => {
        const dir = await tmp();
        const jam = new SimulatedJam(SERVICE);
        const crashed = await JamAdapter.open(opts(dir, dyingSubmitter(jam, false), { batchWindowMs: 60_000 }));
        await crashed.put('a', b('1'));
        const wal = join(dir, 'wal-0.log');
        const good = (await stat(wal)).size;
        await appendFile(wal, Buffer.from([200, 0, 0, 0, 1, 9, 9]));
        const kv = await JamAdapter.open(opts(dir, jam));
        expect(await dump(kv)).toEqual(['a=1']);
        expect((await stat(wal)).size).toBe(good);
        await kv.close();
    });

    it('refuses state it cannot match to the chain', async () => {
        const jam = new SimulatedJam(SERVICE);
        const dir = await tmp();
        const kv = await JamAdapter.open(opts(dir, jam));
        await kv.put('a', b('1'));
        await kv.close();

        // No replica for a shard that has state.
        await expect(JamAdapter.open(opts(await tmp(), jam))).rejects.toThrow(/only reaches 0/);
        await expect(JamAdapter.open({ ...opts('', jam), dataDir: undefined })).rejects.toThrow(ReplicaRecoveryError);
        // Another key: on-chain that is a different, empty shard.
        await expect(JamAdapter.open(opts(dir, jam, { signingSeed: seed(8) }))).rejects.toThrow(/signing key/);
        // A different chain, where the shard is unclaimed.
        await expect(JamAdapter.open(opts(dir, new SimulatedJam(SERVICE)))).rejects.toThrow(/chain is at 0/);
        // Another shard's directory.
        await expect(JamAdapter.open(opts(dir, jam, { shardName: 'orders' }))).rejects.toThrow(/different shard/);
        // A corrupted snapshot.
        const snap = await readFile(join(dir, 'snapshot'));
        snap[snap.length - 40] ^= 1;
        await writeFile(join(dir, 'snapshot'), snap);
        await expect(JamAdapter.open(opts(dir, jam))).rejects.toThrow(/checksum/);
    });

    it('starts from a snapshot copied from a peer', async () => {
        const jam = new SimulatedJam(SERVICE);
        const dir = await tmp();
        const kv = await JamAdapter.open(opts(dir, jam));
        await kv.put('a', b('1'));
        await kv.close();
        const peer = await tmp();
        await writeFile(join(peer, 'snapshot'), await readFile(join(dir, 'snapshot')));
        const replica = await JamAdapter.open(opts(peer, jam));
        expect(await dump(replica)).toEqual(['a=1']);
    });
});
