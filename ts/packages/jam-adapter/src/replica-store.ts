// On-disk state of one shard's replica: a snapshot of the last committed
// state plus a write-ahead log of everything after it. With it, a gateway
// that restarts picks up its shard where it left off. See
// docs/03-data-formats.md ("Replica store").
//
// Files in the store's directory:
//   snapshot         committed state at some seq S (absent: the empty shard, S = 0)
//   wal-<S>.log      records written since that snapshot
//
// WAL records:
//   SHARD   first record of every file: the shard id, so a directory can't
//           be opened for the wrong shard
//   OPS     the ops of one batchWrite, written before the write is acked
//   SEALED  a signed batch payload, written before it is submitted
// On replay, OPS records followed by a SEALED record are covered by it; the
// OPS records after the last SEALED one are the batch that was still open.
//
// Checkpoints write a new snapshot and a new WAL holding only what comes
// after it, then delete the old WAL. The new WAL is complete before the
// snapshot is renamed into place, so a crash at any step leaves either the
// old pair or the new pair intact.

import { closeSync, fsyncSync, openSync } from 'node:fs';
import { type FileHandle, mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { type Bytes, Reader, Writer, eq, hash } from './bytes.js';
import type { BatchOp } from './batch.js';

const SNAPSHOT_MAGIC = new TextEncoder().encode('PPS1');
const REC_SHARD = 0;
const REC_OPS = 1;
const REC_SEALED = 2;
/** Record framing: len u32 ‖ type u8 ‖ body ‖ check (first 8 bytes of H(type ‖ body)). */
const CHECK_LEN = 8;

export interface Snapshot {
    seq: bigint;
    root: Bytes;
    entries: Map<string, Buffer>;
}

export interface RecoveredState {
    snapshot: Snapshot | null;
    /** Signed batch payloads sealed after the snapshot, in WAL order. */
    sealed: Bytes[];
    /** Ops written after the last sealed batch: the batch that was open. */
    openOps: BatchOp[];
}

type JobSpec = { kind: 'append'; buf: Bytes } | { kind: 'checkpoint'; seq: bigint; snapshot: Bytes; wal: Bytes };
type Job = JobSpec & { resolve: () => void; reject: (e: Error) => void };

export class ReplicaStoreError extends Error {}

export class ReplicaStore {
    private jobs: Job[] = [];
    private running = false;
    private broken: Error | null = null;
    private bytes: number;

    private constructor(
        readonly dir: string,
        private readonly shard: Bytes,
        private fh: FileHandle,
        private walSeq: bigint,
        walBytes: number,
    ) {
        this.bytes = walBytes;
    }

    /** Open (creating if needed) the store for `shard` in `dir` and read back what it holds. */
    static async open(dir: string, shard: Bytes): Promise<{ store: ReplicaStore; recovered: RecoveredState }> {
        await mkdir(dir, { recursive: true });
        const snapshot = await readSnapshot(join(dir, 'snapshot'), shard);
        const walSeq = snapshot?.seq ?? 0n;
        const walPath = join(dir, walName(walSeq));

        let raw: Uint8Array;
        try {
            raw = new Uint8Array(await readFile(walPath));
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
            raw = new Uint8Array();
        }
        const { records, goodBytes } = parseRecords(raw);
        if (records.length > 0) {
            const first = records[0]!;
            if (first.type !== REC_SHARD || !eq(first.body, shard)) {
                throw new ReplicaStoreError(`${walPath} belongs to a different shard`);
            }
        }
        const sealed: Bytes[] = [];
        let openOps: BatchOp[] = [];
        for (const r of records.slice(1)) {
            if (r.type === REC_OPS) openOps.push(...decodeOps(r.body));
            else if (r.type === REC_SEALED) {
                sealed.push(r.body);
                openOps = [];
            } else throw new ReplicaStoreError(`${walPath}: unknown record type ${r.type}`);
        }

        // Start the file over if it was empty, or drop a torn tail left by a
        // crash mid-write. Records past the tear were never acknowledged:
        // every append resolves only after its bytes are synced.
        if (records.length === 0) {
            await writeDurable(walPath, record(REC_SHARD, shard));
        } else if (goodBytes < raw.length) {
            const t = await open(walPath, 'r+');
            await t.truncate(goodBytes);
            await t.sync();
            await t.close();
        }
        // Leftovers from a checkpoint that didn't finish.
        for (const f of await readdir(dir)) {
            if (f.endsWith('.tmp') || (f.startsWith('wal-') && f !== walName(walSeq))) await rm(join(dir, f), { force: true });
        }

        const fh = await open(walPath, 'a');
        const size = (await fh.stat()).size;
        return { store: new ReplicaStore(dir, shard, fh, walSeq, size), recovered: { snapshot, sealed, openOps } };
    }

    /** Bytes in the current WAL file. */
    get walBytes(): number {
        return this.bytes;
    }

    /** Resolves once the ops are on disk. */
    appendOps(ops: BatchOp[]): Promise<void> {
        return this.append(record(REC_OPS, encodeOps(ops)));
    }

    /** Resolves once the signed batch is on disk. Submit only after that. */
    appendSealed(payload: Bytes): Promise<void> {
        return this.append(record(REC_SEALED, payload));
    }

    /**
     * Replace the snapshot with `snap` and start a new WAL that holds only
     * `sealed` and `openOps`. The caller builds all of it from memory at one
     * instant; appends queued before this call are already reflected in it,
     * and appends queued after it go to the new WAL.
     */
    checkpoint(snap: Snapshot, sealed: Bytes[], openOps: BatchOp[]): Promise<void> {
        if (snap.seq === this.walSeq && this.jobs.every((j) => j.kind !== 'checkpoint')) {
            // Nothing new is committed; the current pair already covers it.
            return Promise.resolve();
        }
        const w = new Writer().raw(record(REC_SHARD, this.shard));
        for (const p of sealed) w.raw(record(REC_SEALED, p));
        if (openOps.length > 0) w.raw(record(REC_OPS, encodeOps(openOps)));
        const job = { kind: 'checkpoint' as const, seq: snap.seq, snapshot: encodeSnapshot(this.shard, snap), wal: w.finish() };
        return this.enqueue(job);
    }

    /** Wait for queued writes, then close the file. */
    async close(): Promise<void> {
        await this.enqueue({ kind: 'append', buf: new Uint8Array() }).catch(() => {});
        await this.fh.close();
    }

    private append(buf: Bytes): Promise<void> {
        return this.enqueue({ kind: 'append', buf });
    }

    private enqueue(job: JobSpec): Promise<void> {
        if (this.broken) return Promise.reject(this.broken);
        return new Promise((resolve, reject) => {
            this.jobs.push({ ...job, resolve, reject });
            if (!this.running) void this.run();
        });
    }

    private async run(): Promise<void> {
        this.running = true;
        try {
            while (this.jobs.length > 0) {
                const head = this.jobs[0]!;
                if (head.kind === 'checkpoint') {
                    this.jobs.shift();
                    try {
                        await this.doCheckpoint(head);
                        head.resolve();
                    } catch (e) {
                        this.fail(e as Error, [head]);
                    }
                    continue;
                }
                // Group commit: every append queued so far, one write, one sync.
                let n = 0;
                while (n < this.jobs.length && this.jobs[n]!.kind === 'append') n++;
                const batch = this.jobs.splice(0, n) as Extract<Job, { kind: 'append' }>[];
                const buf = concat(batch.map((j) => j.buf));
                try {
                    if (buf.length > 0) {
                        await this.fh.write(buf);
                        await this.fh.datasync();
                        this.bytes += buf.length;
                    }
                    batch.forEach((j) => j.resolve());
                } catch (e) {
                    this.fail(e as Error, batch);
                }
            }
        } finally {
            this.running = false;
        }
    }

    private async doCheckpoint(job: Extract<Job, { kind: 'checkpoint' }>): Promise<void> {
        const oldPath = join(this.dir, walName(this.walSeq));
        const newPath = join(this.dir, walName(job.seq));
        // 1. the new WAL, complete and synced
        await writeDurable(newPath, job.wal);
        // 2. the snapshot that points at it
        await writeDurable(join(this.dir, 'snapshot'), job.snapshot);
        syncDir(this.dir);
        // 3. switch over and drop the old WAL
        await this.fh.close();
        this.fh = await open(newPath, 'a');
        this.walSeq = job.seq;
        this.bytes = job.wal.length;
        if (oldPath !== newPath) await rm(oldPath, { force: true });
    }

    private fail(e: Error, jobs: Job[]): void {
        this.broken = new ReplicaStoreError(`replica store write failed: ${e.message}`);
        for (const j of [...jobs, ...this.jobs]) j.reject(this.broken);
        this.jobs = [];
    }
}

function walName(seq: bigint): string {
    return `wal-${seq}.log`;
}

/** Write via a temp file and rename, syncing both, so readers see all of it or none. */
async function writeDurable(path: string, data: Bytes): Promise<void> {
    const tmp = `${path}.tmp`;
    const fh = await open(tmp, 'w');
    try {
        await fh.write(data);
        await fh.sync();
    } finally {
        await fh.close();
    }
    await rename(tmp, path);
}

function syncDir(dir: string): void {
    // Makes the renames durable. Not supported on every platform (Windows).
    try {
        const fd = openSync(dir, 'r');
        try {
            fsyncSync(fd);
        } finally {
            closeSync(fd);
        }
    } catch {
        /* best effort */
    }
}

function concat(parts: Bytes[]): Bytes {
    if (parts.length === 1) return parts[0]!;
    const w = new Writer();
    for (const p of parts) w.raw(p);
    return w.finish();
}

function record(type: number, body: Bytes): Bytes {
    const t = Uint8Array.of(type);
    const check = hash(new Writer().raw(t).raw(body).finish()).subarray(0, CHECK_LEN);
    return new Writer().u32(body.length).raw(t).raw(body).raw(check).finish();
}

/** Every intact record, and where the intact prefix of the file ends. */
function parseRecords(raw: Bytes): { records: { type: number; body: Bytes }[]; goodBytes: number } {
    const records: { type: number; body: Bytes }[] = [];
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let at = 0;
    while (raw.length - at >= 5 + CHECK_LEN) {
        const len = view.getUint32(at, true);
        const end = at + 5 + len + CHECK_LEN;
        if (end > raw.length) break;
        const typed = raw.subarray(at + 4, at + 5 + len);
        if (!eq(hash(typed).subarray(0, CHECK_LEN), raw.subarray(at + 5 + len, end))) break;
        records.push({ type: typed[0]!, body: typed.subarray(1) });
        at = end;
    }
    return { records, goodBytes: at };
}

function encodeOps(ops: BatchOp[]): Bytes {
    const w = new Writer().u32(ops.length);
    for (const o of ops) {
        if (o.op === 'put') w.u8(0).bytes(o.key).bytes(o.value);
        else w.u8(1).bytes(o.key);
    }
    return w.finish();
}

function decodeOps(b: Bytes): BatchOp[] {
    const r = new Reader(b);
    const n = r.u32();
    const ops: BatchOp[] = [];
    for (let i = 0; i < n; i++) {
        const tag = r.u8();
        const key = r.take(r.u32());
        if (tag === 0) ops.push({ op: 'put', key, value: r.take(r.u32()) });
        else if (tag === 1) ops.push({ op: 'delete', key });
        else throw new ReplicaStoreError('bad op tag in WAL');
    }
    return ops;
}

/** magic ‖ shard ‖ seq ‖ root ‖ count ‖ (key, value)* ‖ H(all of the above) */
export function encodeSnapshot(shard: Bytes, s: Snapshot): Bytes {
    const w = new Writer().raw(SNAPSHOT_MAGIC).raw(shard).u64(s.seq).raw(s.root).u32(s.entries.size);
    const enc = new TextEncoder();
    for (const [k, v] of s.entries) w.bytes(enc.encode(k)).bytes(v);
    const body = w.finish();
    return new Writer().raw(body).raw(hash(body)).finish();
}

export function decodeSnapshot(raw: Bytes, shard: Bytes): Snapshot {
    if (raw.length < 32) throw new ReplicaStoreError('snapshot is truncated');
    const body = raw.subarray(0, raw.length - 32);
    if (!eq(hash(body), raw.subarray(raw.length - 32))) throw new ReplicaStoreError('snapshot checksum mismatch');
    const r = new Reader(body);
    if (!eq(r.take(4), SNAPSHOT_MAGIC)) throw new ReplicaStoreError('not a replica snapshot');
    if (!eq(r.array32(), shard)) throw new ReplicaStoreError('snapshot belongs to a different shard');
    const seq = r.u64();
    const root = r.array32().slice();
    const n = r.u32();
    const dec = new TextDecoder();
    const entries = new Map<string, Buffer>();
    for (let i = 0; i < n; i++) {
        const k = dec.decode(r.take(r.u32()));
        const v = r.take(r.u32());
        entries.set(k, Buffer.from(v.buffer, v.byteOffset, v.byteLength));
    }
    if (r.remaining !== 0) throw new ReplicaStoreError('snapshot has trailing bytes');
    return { seq, root, entries };
}

async function readSnapshot(path: string, shard: Bytes): Promise<Snapshot | null> {
    let raw: Buffer;
    try {
        raw = await readFile(path);
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw e;
    }
    return decodeSnapshot(new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength), shard);
}

