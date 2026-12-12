//! Accumulate: the per-shard compare-and-swap on service state.

use alloc::vec::Vec;

use crate::hash::{Hash, ZERO};
use crate::refine::{decode_output, Accepted};

pub const SHARD_PREFIX: &[u8] = b"shard/";
pub const SHARD_STATE_LEN: usize = 8 + 32 + 32 + 32;

/// The write failed, typically because the service balance can't cover the new state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StorageFull;

/// Service storage as accumulate sees it.
pub trait Storage {
    fn get(&self, key: &[u8]) -> Option<Vec<u8>>;
    fn set(&mut self, key: &[u8], value: &[u8]) -> Result<(), StorageFull>;
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShardState {
    pub seq: u64,
    pub root: Hash,
    pub signer: [u8; 32],
    pub last_record_hash: Hash,
}

impl ShardState {
    pub fn encode(&self) -> [u8; SHARD_STATE_LEN] {
        let mut out = [0u8; SHARD_STATE_LEN];
        out[..8].copy_from_slice(&self.seq.to_le_bytes());
        out[8..40].copy_from_slice(&self.root);
        out[40..72].copy_from_slice(&self.signer);
        out[72..].copy_from_slice(&self.last_record_hash);
        out
    }

    pub fn decode(b: &[u8]) -> Option<Self> {
        if b.len() != SHARD_STATE_LEN {
            return None;
        }
        Some(Self {
            seq: u64::from_le_bytes(b[..8].try_into().ok()?),
            root: b[8..40].try_into().ok()?,
            signer: b[40..72].try_into().ok()?,
            last_record_hash: b[72..].try_into().ok()?,
        })
    }
}

/// Storage key of a shard's entry: `"shard/" ‖ signer ‖ shard`.
///
/// Shards are namespaced by the key that signs them, so nobody can claim a
/// shard name before its owner does: the same name under another key is a
/// different shard.
pub fn shard_key(signer: &[u8; 32], shard: &Hash) -> Vec<u8> {
    let mut k = Vec::with_capacity(SHARD_PREFIX.len() + 64);
    k.extend_from_slice(SHARD_PREFIX);
    k.extend_from_slice(signer);
    k.extend_from_slice(shard);
    k
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Outcome {
    Committed { shard: Hash, seq: u64, record_hash: Hash },
    /// Refine rejected the batch, or the output is unreadable.
    RefineRejected(Option<u8>),
    WrongSigner,
    /// Not the next seq for the shard: a retry of a committed batch, or out of order.
    WrongSeq { expected: u64, got: u64 },
    PrevRootMismatch,
    StorageFull,
}

/// Apply one refine output to storage.
pub fn apply<S: Storage>(store: &mut S, output: &[u8]) -> Outcome {
    let a: Accepted = match decode_output(output) {
        Ok(a) => a,
        Err(code) => return Outcome::RefineRejected(code),
    };
    let key = shard_key(&a.signer, &a.shard);
    let current = store.get(&key).and_then(|b| ShardState::decode(&b));
    match &current {
        None => {
            // First batch starts the shard.
            if a.seq != 1 {
                return Outcome::WrongSeq { expected: 1, got: a.seq };
            }
            if a.prev_root != ZERO {
                return Outcome::PrevRootMismatch;
            }
        }
        Some(s) => {
            // Can't differ while the key includes the signer; kept in case
            // signer rotation (phase 4) changes that.
            if s.signer != a.signer {
                return Outcome::WrongSigner;
            }
            if a.seq != s.seq + 1 {
                return Outcome::WrongSeq { expected: s.seq + 1, got: a.seq };
            }
            if a.prev_root != s.root {
                return Outcome::PrevRootMismatch;
            }
        }
    }
    let next = ShardState { seq: a.seq, root: a.new_root, signer: a.signer, last_record_hash: a.record_hash };
    if store.set(&key, &next.encode()).is_err() {
        return Outcome::StorageFull;
    }
    Outcome::Committed { shard: a.shard, seq: a.seq, record_hash: a.record_hash }
}
