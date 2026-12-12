//! Sparse Merkle tree with shortcut leaves: proof verification and the two
//! state transitions (put, delete). See `docs/03-data-formats.md`.
//!
//! The verifier never trusts the prover's description of the tree: every
//! claim (terminal, neighbor) is checked by hash, and the canonical-form rules
//! stop a prover from placing a leaf deeper than it belongs.

use alloc::vec;
use alloc::vec::Vec;

use crate::codec::{DecodeError, Reader, Writer};
use crate::hash::{hash_parts, Hash, ZERO};

pub const MAX_DEPTH: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProofError {
    /// The proof doesn't hash to the expected root.
    RootMismatch,
    /// The proof is structurally wrong for this key or operation.
    Invalid,
}

pub fn bit(kh: &Hash, i: usize) -> u8 {
    (kh[i / 8] >> (7 - (i % 8))) & 1
}

pub fn leaf_hash(kh: &Hash, vh: &Hash) -> Hash {
    hash_parts(&[&[0x00], kh, vh])
}

pub fn node(l: &Hash, r: &Hash) -> Hash {
    if *l == ZERO && *r == ZERO {
        ZERO
    } else {
        hash_parts(&[&[0x01], l, r])
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Terminal {
    Empty,
    Leaf { kh: Hash, vh: Hash },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Neighbor {
    None,
    Leaf { kh: Hash, vh: Hash },
    Internal { left: Hash, right: Hash },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Proof {
    /// Siblings for depths `0..depth`, with zeros expanded. `siblings.len()` is the depth.
    pub siblings: Vec<Hash>,
    pub terminal: Terminal,
    pub neighbor: Neighbor,
}

impl Proof {
    pub fn depth(&self) -> usize {
        self.siblings.len()
    }

    pub fn decode(r: &mut Reader) -> Result<Self, DecodeError> {
        let depth = r.u16()? as usize;
        if depth > MAX_DEPTH {
            return Err(DecodeError);
        }
        let bitmap: [u8; 32] = r.array()?;
        let mut siblings = vec![ZERO; depth];
        #[allow(clippy::needless_range_loop)] // i indexes the bitmap too
        for i in 0..MAX_DEPTH {
            if bit(&bitmap, i) == 1 {
                if i >= depth {
                    return Err(DecodeError);
                }
                siblings[i] = r.array()?;
                // A set bit must mean a non-zero sibling, so each proof has one encoding.
                if siblings[i] == ZERO {
                    return Err(DecodeError);
                }
            }
        }
        let terminal = match r.u8()? {
            0 => Terminal::Empty,
            1 => Terminal::Leaf { kh: r.array()?, vh: r.array()? },
            _ => return Err(DecodeError),
        };
        let neighbor = match r.u8()? {
            0 => Neighbor::None,
            1 => Neighbor::Leaf { kh: r.array()?, vh: r.array()? },
            2 => Neighbor::Internal { left: r.array()?, right: r.array()? },
            _ => return Err(DecodeError),
        };
        Ok(Self { siblings, terminal, neighbor })
    }

    pub fn encode(&self, w: &mut Writer) {
        let depth = self.depth();
        w.u16(depth as u16);
        let mut bitmap = [0u8; 32];
        for (i, s) in self.siblings.iter().enumerate() {
            if *s != ZERO {
                bitmap[i / 8] |= 1 << (7 - (i % 8));
            }
        }
        w.raw(&bitmap);
        for s in self.siblings.iter().filter(|s| **s != ZERO) {
            w.raw(s);
        }
        match &self.terminal {
            Terminal::Empty => {
                w.u8(0);
            }
            Terminal::Leaf { kh, vh } => {
                w.u8(1).raw(kh).raw(vh);
            }
        }
        match &self.neighbor {
            Neighbor::None => {
                w.u8(0);
            }
            Neighbor::Leaf { kh, vh } => {
                w.u8(1).raw(kh).raw(vh);
            }
            Neighbor::Internal { left, right } => {
                w.u8(2).raw(left).raw(right);
            }
        }
    }
}

/// Hash `h`, the node at depth `from`, up to the root along `kh`'s path.
fn fold_up(kh: &Hash, mut h: Hash, siblings: &[Hash], from: usize) -> Hash {
    for i in (0..from).rev() {
        h = if bit(kh, i) == 0 { node(&h, &siblings[i]) } else { node(&siblings[i], &h) };
    }
    h
}

/// Check the proof for `kh` against `root`, including the canonical-form rules.
pub fn verify(root: &Hash, kh: &Hash, proof: &Proof) -> Result<(), ProofError> {
    let d = proof.depth();
    let terminal_hash = match &proof.terminal {
        Terminal::Empty => ZERO,
        Terminal::Leaf { kh: other, vh } => {
            // A leaf found on kh's path must share kh's path bits down to it.
            if (0..d).any(|i| bit(other, i) != bit(kh, i)) {
                return Err(ProofError::Invalid);
            }
            leaf_hash(other, vh)
        }
    };
    // Canonical form: below the root, a terminal's parent always has a
    // non-empty other child. Without this check a prover could claim an
    // empty slot deeper than it really is and get a non-canonical root.
    if d > 0 && proof.siblings[d - 1] == ZERO {
        return Err(ProofError::Invalid);
    }
    if fold_up(kh, terminal_hash, &proof.siblings, d) != *root {
        return Err(ProofError::RootMismatch);
    }
    Ok(())
}

/// The root after setting `kh` to `vh`.
pub fn apply_put(root: &Hash, kh: &Hash, vh: &Hash, proof: &Proof) -> Result<Hash, ProofError> {
    verify(root, kh, proof)?;
    let d = proof.depth();
    let new_leaf = leaf_hash(kh, vh);
    let subtree = match &proof.terminal {
        Terminal::Empty => new_leaf,
        Terminal::Leaf { kh: other, .. } if other == kh => new_leaf,
        Terminal::Leaf { kh: other, vh: other_vh } => {
            let p = (d..MAX_DEPTH).find(|&i| bit(kh, i) != bit(other, i)).ok_or(ProofError::Invalid)?;
            let other_leaf = leaf_hash(other, other_vh);
            let mut h = if bit(kh, p) == 0 { node(&new_leaf, &other_leaf) } else { node(&other_leaf, &new_leaf) };
            for i in (d..p).rev() {
                h = if bit(kh, i) == 0 { node(&h, &ZERO) } else { node(&ZERO, &h) };
            }
            h
        }
    };
    Ok(fold_up(kh, subtree, &proof.siblings, d))
}

/// The root after removing `kh`, which must be present.
pub fn apply_delete(root: &Hash, kh: &Hash, proof: &Proof) -> Result<Hash, ProofError> {
    verify(root, kh, proof)?;
    match &proof.terminal {
        Terminal::Leaf { kh: other, .. } if other == kh => {}
        _ => return Err(ProofError::Invalid),
    }
    let d = proof.depth();
    if d == 0 {
        return Ok(ZERO);
    }
    let s = &proof.siblings;
    let neighbor = &s[d - 1]; // non-zero, checked by verify
    match &proof.neighbor {
        Neighbor::Internal { left, right } => {
            if hash_parts(&[&[0x01], left, right]) != *neighbor {
                return Err(ProofError::Invalid);
            }
            Ok(fold_up(kh, ZERO, s, d))
        }
        Neighbor::Leaf { kh: nkh, vh: nvh } => {
            if leaf_hash(nkh, nvh) != *neighbor {
                return Err(ProofError::Invalid);
            }
            // The neighbor leaf is now alone in the subtree at depth d-1, so it
            // moves up past every empty sibling, then hashing resumes normally.
            let mut depth = d - 1;
            while depth > 0 && s[depth - 1] == ZERO {
                depth -= 1;
            }
            Ok(fold_up(kh, *neighbor, s, depth))
        }
        Neighbor::None => Err(ProofError::Invalid),
    }
}
