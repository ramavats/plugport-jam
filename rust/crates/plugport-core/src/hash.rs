//! BLAKE2b-256 and the domain-separated hashes used throughout.

use blake2::digest::consts::U32;
use blake2::{Blake2b, Digest};

pub type Hash = [u8; 32];
pub const ZERO: Hash = [0u8; 32];

pub const SHARD_DOMAIN: &[u8] = b"plugport/shard/v1";
pub const BATCH_DOMAIN: &[u8] = b"plugport/batch/v1";

type Blake2b256 = Blake2b<U32>;

/// `H(parts[0] ‖ parts[1] ‖ ...)`.
pub fn hash_parts(parts: &[&[u8]]) -> Hash {
    let mut h = Blake2b256::new();
    for p in parts {
        h.update(p);
    }
    h.finalize().into()
}

pub fn hash(data: &[u8]) -> Hash {
    hash_parts(&[data])
}

pub fn shard_id(name: &str) -> Hash {
    hash_parts(&[SHARD_DOMAIN, name.as_bytes()])
}
