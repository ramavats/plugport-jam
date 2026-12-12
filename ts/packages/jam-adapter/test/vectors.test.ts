// The TypeScript builder must produce the exact bytes the Rust tests generated.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { type BatchOp, signBatch } from '../src/batch.js';
import { fromHex, hash, shardId, toHex, utf8 } from '../src/bytes.js';
import { type Proof, SparseMerkleTree } from '../src/smt.js';

const vectors = JSON.parse(readFileSync(new URL('../../../../test-vectors/batches-v1.json', import.meta.url), 'utf8'));

describe('cross-language vectors', () => {
    it('shard id matches', () => {
        expect(toHex(shardId(vectors.shard_name))).toBe(vectors.shard);
    });

    it('every batch is byte-identical to the Rust build', () => {
        let tree = SparseMerkleTree.empty();
        const seed = fromHex(vectors.signing_seed);
        for (const v of vectors.batches) {
            expect(toHex(tree.root)).toBe(v.prev_root);
            const prevRoot = tree.root;
            const ops: BatchOp[] = [];
            const proofs: Proof[] = [];
            for (const o of v.ops) {
                const key = utf8(o.key);
                const kh = hash(key);
                proofs.push(tree.prove(kh));
                if (o.op === 'put') {
                    const value = utf8(o.value);
                    ops.push({ op: 'put', key, value });
                    tree = tree.put(kh, hash(value));
                } else {
                    ops.push({ op: 'delete', key });
                    tree = tree.delete(kh);
                }
            }
            const signed = signBatch(seed, { serviceId: vectors.service_id, shard: fromHex(vectors.shard), seq: BigInt(v.seq), prevRoot, newRoot: tree.root }, ops, proofs);
            expect(toHex(tree.root)).toBe(v.new_root);
            expect(toHex(signed.recordHash)).toBe(v.record_hash);
            expect(signed.segmentCount).toBe(v.segment_count);
            expect(toHex(signed.payload)).toBe(v.payload);
        }
    });
});
