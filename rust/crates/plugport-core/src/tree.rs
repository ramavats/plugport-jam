//! A simple reference tree that holds every leaf and generates proofs.
//!
//! Only for tests and tooling: it recomputes subtrees from scratch, so it is
//! O(n) per proof. The production tree lives in the TypeScript replica.

use alloc::collections::BTreeMap;
use alloc::vec::Vec;

use crate::hash::{Hash, ZERO};
use crate::smt::{bit, leaf_hash, node, Neighbor, Proof, Terminal};

#[derive(Default, Clone)]
pub struct RefTree {
    /// key hash → value hash. BTreeMap order equals path order.
    leaves: BTreeMap<Hash, Hash>,
}

type Leaf = (Hash, Hash);

fn split(leaves: &[Leaf], depth: usize) -> (&[Leaf], &[Leaf]) {
    let at = leaves.iter().position(|(kh, _)| bit(kh, depth) == 1).unwrap_or(leaves.len());
    leaves.split_at(at)
}

fn subtree(leaves: &[(Hash, Hash)], depth: usize) -> Hash {
    match leaves {
        [] => ZERO,
        [(kh, vh)] => leaf_hash(kh, vh),
        _ => {
            let (l, r) = split(leaves, depth);
            node(&subtree(l, depth + 1), &subtree(r, depth + 1))
        }
    }
}

impl RefTree {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&mut self, kh: Hash, vh: Hash) {
        self.leaves.insert(kh, vh);
    }

    pub fn remove(&mut self, kh: &Hash) -> bool {
        self.leaves.remove(kh).is_some()
    }

    fn sorted(&self) -> Vec<(Hash, Hash)> {
        self.leaves.iter().map(|(k, v)| (*k, *v)).collect()
    }

    pub fn root(&self) -> Hash {
        subtree(&self.sorted(), 0)
    }

    /// Proof for `kh`. The neighbor is filled in whenever the terminal is
    /// below the root, so the same proof works for put and delete.
    pub fn prove(&self, kh: &Hash) -> Proof {
        let all = self.sorted();
        let mut cur: &[(Hash, Hash)] = &all;
        let mut depth = 0;
        let mut siblings = Vec::new();
        let mut neighbor = Neighbor::None;
        loop {
            match cur {
                [] => {
                    return Proof { siblings, terminal: Terminal::Empty, neighbor };
                }
                [(k, v)] => {
                    return Proof { siblings, terminal: Terminal::Leaf { kh: *k, vh: *v }, neighbor };
                }
                _ => {
                    let (l, r) = split(cur, depth);
                    let (mine, other) = if bit(kh, depth) == 0 { (l, r) } else { (r, l) };
                    siblings.push(subtree(other, depth + 1));
                    neighbor = match other {
                        [] => Neighbor::None,
                        [(k, v)] => Neighbor::Leaf { kh: *k, vh: *v },
                        _ => {
                            let (ol, or) = split(other, depth + 1);
                            Neighbor::Internal { left: subtree(ol, depth + 2), right: subtree(or, depth + 2) }
                        }
                    };
                    cur = mine;
                    depth += 1;
                }
            }
        }
    }
}
