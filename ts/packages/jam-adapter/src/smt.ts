// Sparse Merkle tree with shortcut leaves (docs/03-data-formats.md).
//
// Two halves:
//   - SparseMerkleTree: the replica's tree. Persistent (copy-on-write), so a
//     snapshot of any earlier root is free and cheap to keep.
//   - verifyProof / applyPut / applyDelete: the same checks the Rust service
//     runs, for clients verifying reads and for the in-process simulator.

import { type Bytes, ZERO, Writer, eq, hashParts, isZero } from './bytes.js';

const LEAF_TAG = Uint8Array.of(0x00);
const NODE_TAG = Uint8Array.of(0x01);
export const MAX_DEPTH = 256;

export function bit(kh: Bytes, i: number): number {
    return (kh[i >> 3]! >> (7 - (i & 7))) & 1;
}

export function leafHash(kh: Bytes, vh: Bytes): Bytes {
    return hashParts(LEAF_TAG, kh, vh);
}

export function nodeHash(l: Bytes, r: Bytes): Bytes {
    return isZero(l) && isZero(r) ? ZERO : hashParts(NODE_TAG, l, r);
}

export type Terminal = { kind: 'empty' } | { kind: 'leaf'; kh: Bytes; vh: Bytes };
export type Neighbor =
    | { kind: 'none' }
    | { kind: 'leaf'; kh: Bytes; vh: Bytes }
    | { kind: 'internal'; left: Bytes; right: Bytes };

export interface Proof {
    /** Siblings for depths 0..depth-1, zeros included. */
    siblings: Bytes[];
    terminal: Terminal;
    neighbor: Neighbor;
}

export function encodeProof(p: Proof, w: Writer): void {
    w.u16(p.siblings.length);
    const bitmap = new Uint8Array(32);
    p.siblings.forEach((s, i) => {
        if (!isZero(s)) bitmap[i >> 3]! |= 1 << (7 - (i & 7));
    });
    w.raw(bitmap);
    for (const s of p.siblings) if (!isZero(s)) w.raw(s);
    if (p.terminal.kind === 'empty') w.u8(0);
    else w.u8(1).raw(p.terminal.kh).raw(p.terminal.vh);
    switch (p.neighbor.kind) {
        case 'none':
            w.u8(0);
            break;
        case 'leaf':
            w.u8(1).raw(p.neighbor.kh).raw(p.neighbor.vh);
            break;
        case 'internal':
            w.u8(2).raw(p.neighbor.left).raw(p.neighbor.right);
            break;
    }
}

// ---- The replica's tree ----

type Leaf = { kind: 'leaf'; kh: Bytes; vh: Bytes; hash: Bytes };
type Inner = { kind: 'inner'; left: Node; right: Node; hash: Bytes };
type Node = Leaf | Inner | null;

const hashOf = (n: Node): Bytes => (n ? n.hash : ZERO);

function makeLeaf(kh: Bytes, vh: Bytes): Leaf {
    return { kind: 'leaf', kh, vh, hash: leafHash(kh, vh) };
}

/** Canonical parent: a subtree holding a single leaf is that leaf. */
function join(left: Node, right: Node): Node {
    if (left === null && right === null) return null;
    if (left === null && right!.kind === 'leaf') return right;
    if (right === null && left!.kind === 'leaf') return left;
    return { kind: 'inner', left, right, hash: nodeHash(hashOf(left), hashOf(right)) };
}

/** The subtree at `depth` holding two leaves that share bits up to `depth`. */
function pair(a: Leaf, b: Leaf, depth: number): Inner {
    const ba = bit(a.kh, depth);
    if (ba !== bit(b.kh, depth)) {
        const [left, right] = ba === 0 ? [a, b] : [b, a];
        return { kind: 'inner', left, right, hash: nodeHash(left.hash, right.hash) };
    }
    const child = pair(a, b, depth + 1);
    const [left, right] = ba === 0 ? [child, null] : [null, child];
    return { kind: 'inner', left, right, hash: nodeHash(hashOf(left), hashOf(right)) };
}

function insert(n: Node, leaf: Leaf, depth: number): Node {
    if (n === null) return leaf;
    if (n.kind === 'leaf') return eq(n.kh, leaf.kh) ? leaf : pair(n, leaf, depth);
    return bit(leaf.kh, depth) === 0
        ? join(insert(n.left, leaf, depth + 1), n.right)
        : join(n.left, insert(n.right, leaf, depth + 1));
}

function remove(n: Node, kh: Bytes, depth: number): Node {
    if (n === null) return null;
    if (n.kind === 'leaf') return eq(n.kh, kh) ? null : n;
    return bit(kh, depth) === 0
        ? join(remove(n.left, kh, depth + 1), n.right)
        : join(n.left, remove(n.right, kh, depth + 1));
}

export class SparseMerkleTree {
    private constructor(private top: Node) {}

    static empty(): SparseMerkleTree {
        return new SparseMerkleTree(null);
    }

    get root(): Bytes {
        return hashOf(this.top);
    }

    /** A new tree; this one is unchanged. */
    put(kh: Bytes, vh: Bytes): SparseMerkleTree {
        return new SparseMerkleTree(insert(this.top, makeLeaf(kh, vh), 0));
    }

    delete(kh: Bytes): SparseMerkleTree {
        return new SparseMerkleTree(remove(this.top, kh, 0));
    }

    prove(kh: Bytes): Proof {
        let n = this.top;
        let depth = 0;
        const siblings: Bytes[] = [];
        let neighbor: Neighbor = { kind: 'none' };
        while (n !== null && n.kind === 'inner') {
            const right = bit(kh, depth) === 1;
            const other = right ? n.left : n.right;
            siblings.push(hashOf(other));
            neighbor =
                other === null
                    ? { kind: 'none' }
                    : other.kind === 'leaf'
                      ? { kind: 'leaf', kh: other.kh, vh: other.vh }
                      : { kind: 'internal', left: hashOf(other.left), right: hashOf(other.right) };
            n = right ? n.right : n.left;
            depth++;
        }
        const terminal: Terminal = n === null ? { kind: 'empty' } : { kind: 'leaf', kh: n.kh, vh: n.vh };
        return { siblings, terminal, neighbor };
    }
}

// ---- Verification (mirrors plugport-core/src/smt.rs) ----

export class ProofError extends Error {}

function foldUp(kh: Bytes, h: Bytes, siblings: Bytes[], from: number): Bytes {
    for (let i = from - 1; i >= 0; i--) {
        const s = siblings[i]!;
        h = bit(kh, i) === 0 ? nodeHash(h, s) : nodeHash(s, h);
    }
    return h;
}

export function verifyProof(root: Bytes, kh: Bytes, p: Proof): void {
    const d = p.siblings.length;
    if (d > MAX_DEPTH) throw new ProofError('proof too deep');
    let th = ZERO;
    if (p.terminal.kind === 'leaf') {
        for (let i = 0; i < d; i++) {
            if (bit(p.terminal.kh, i) !== bit(kh, i)) throw new ProofError('terminal leaf off path');
        }
        th = leafHash(p.terminal.kh, p.terminal.vh);
    }
    if (d > 0 && isZero(p.siblings[d - 1]!)) throw new ProofError('non-canonical terminal');
    if (!eq(foldUp(kh, th, p.siblings, d), root)) throw new ProofError('root mismatch');
}

export function applyPut(root: Bytes, kh: Bytes, vh: Bytes, p: Proof): Bytes {
    verifyProof(root, kh, p);
    const d = p.siblings.length;
    const leaf = leafHash(kh, vh);
    let sub: Bytes;
    if (p.terminal.kind === 'empty' || eq(p.terminal.kh, kh)) {
        sub = leaf;
    } else {
        const other = p.terminal.kh;
        let pos = d;
        while (pos < MAX_DEPTH && bit(kh, pos) === bit(other, pos)) pos++;
        if (pos === MAX_DEPTH) throw new ProofError('identical key hashes');
        const otherLeaf = leafHash(other, p.terminal.vh);
        sub = bit(kh, pos) === 0 ? nodeHash(leaf, otherLeaf) : nodeHash(otherLeaf, leaf);
        for (let i = pos - 1; i >= d; i--) sub = bit(kh, i) === 0 ? nodeHash(sub, ZERO) : nodeHash(ZERO, sub);
    }
    return foldUp(kh, sub, p.siblings, d);
}

export function applyDelete(root: Bytes, kh: Bytes, p: Proof): Bytes {
    verifyProof(root, kh, p);
    if (p.terminal.kind !== 'leaf' || !eq(p.terminal.kh, kh)) throw new ProofError('key not present');
    const d = p.siblings.length;
    if (d === 0) return ZERO;
    const s = p.siblings;
    const neighbor = s[d - 1]!;
    if (p.neighbor.kind === 'internal') {
        if (!eq(hashParts(NODE_TAG, p.neighbor.left, p.neighbor.right), neighbor)) throw new ProofError('bad neighbor');
        return foldUp(kh, ZERO, s, d);
    }
    if (p.neighbor.kind === 'leaf') {
        if (!eq(leafHash(p.neighbor.kh, p.neighbor.vh), neighbor)) throw new ProofError('bad neighbor');
        let depth = d - 1;
        while (depth > 0 && isZero(s[depth - 1]!)) depth--;
        return foldUp(kh, neighbor, s, depth);
    }
    throw new ProofError('missing neighbor');
}
