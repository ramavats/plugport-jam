import { describe, expect, it } from 'vitest';
import { ZERO, eq, hash } from '../src/bytes.js';
import { ProofError, SparseMerkleTree, applyDelete, applyPut, verifyProof } from '../src/smt.js';

const kh = (i: number) => hash(new Uint8Array(new Uint32Array([i]).buffer));

function rng(seed: number) {
    let s = seed >>> 0 || 1;
    return (n: number) => {
        s ^= s << 13;
        s >>>= 0;
        s ^= s >>> 17;
        s ^= s << 5;
        s >>>= 0;
        return s % n;
    };
}

describe('sparse Merkle tree', () => {
    it('tree updates and the verifier agree on every root', () => {
        for (let seed = 1; seed <= 10; seed++) {
            const rand = rng(seed * 7919);
            let tree = SparseMerkleTree.empty();
            let root = ZERO;
            const live = new Set<number>();
            for (let step = 0; step < 400; step++) {
                if (live.size > 0 && rand(3) === 0) {
                    const id = [...live][rand(live.size)]!;
                    live.delete(id);
                    root = applyDelete(root, kh(id), tree.prove(kh(id)));
                    tree = tree.delete(kh(id));
                } else {
                    const id = rand(250);
                    const v = kh(100000 + rand(1 << 30));
                    root = applyPut(root, kh(id), v, tree.prove(kh(id)));
                    tree = tree.put(kh(id), v);
                    live.add(id);
                }
                expect(eq(root, tree.root)).toBe(true);
            }
        }
    });

    it('root does not depend on insertion order, and empties back to zero', () => {
        let a = SparseMerkleTree.empty();
        let b = SparseMerkleTree.empty();
        for (let i = 0; i < 60; i++) a = a.put(kh(i), kh(i));
        for (let i = 59; i >= 0; i--) b = b.put(kh(i), kh(i));
        expect(eq(a.root, b.root)).toBe(true);
        for (let i = 0; i < 60; i++) a = a.delete(kh(i));
        expect(eq(a.root, ZERO)).toBe(true);
    });

    it('old snapshots keep their root', () => {
        const t1 = SparseMerkleTree.empty().put(kh(1), kh(1));
        const r1 = t1.root;
        t1.put(kh(2), kh(2));
        expect(eq(t1.root, r1)).toBe(true);
    });

    it('rejects an empty slot claimed one level too deep', () => {
        let t = SparseMerkleTree.empty();
        for (let i = 0; i < 10; i++) t = t.put(kh(i), kh(i));
        let target = 100;
        while (t.prove(kh(target)).terminal.kind !== 'empty') target++;
        const p = t.prove(kh(target));
        p.siblings.push(ZERO);
        expect(() => verifyProof(t.root, kh(target), p)).toThrow(ProofError);
    });
});
