#![allow(dead_code)]

use ed25519_dalek::{Signer, SigningKey};
use plugport_core::batch::{encode_body, encode_payload, signing_digest, Header, Op};
use plugport_core::hash::hash;
use plugport_core::tree::RefTree;
use plugport_core::Hash;

/// Deterministic PRNG so failures reproduce.
pub struct Rng(pub u64);

impl Rng {
    pub fn next(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    pub fn below(&mut self, n: u64) -> u64 {
        self.next() % n
    }
}

pub fn test_key() -> SigningKey {
    SigningKey::from_bytes(&[7u8; 32])
}

pub enum OwnedOp {
    Put(Vec<u8>, Vec<u8>),
    Delete(Vec<u8>),
}

/// Build a signed payload, applying `ops` to `tree` as it goes.
pub fn build_batch(
    sk: &SigningKey,
    service_id: u32,
    shard: Hash,
    seq: u64,
    tree: &mut RefTree,
    ops: &[OwnedOp],
) -> Vec<u8> {
    let prev_root = tree.root();
    let mut proofs = Vec::new();
    for op in ops {
        match op {
            OwnedOp::Put(k, v) => {
                proofs.push(tree.prove(&hash(k)));
                tree.insert(hash(k), hash(v));
            }
            OwnedOp::Delete(k) => {
                proofs.push(tree.prove(&hash(k)));
                tree.remove(&hash(k));
            }
        }
    }
    let header = Header {
        service_id,
        shard,
        seq,
        prev_root,
        new_root: tree.root(),
        signer: sk.verifying_key().to_bytes(),
    };
    let borrowed: Vec<Op> = ops
        .iter()
        .map(|o| match o {
            OwnedOp::Put(k, v) => Op::Put { key: k, value: v },
            OwnedOp::Delete(k) => Op::Delete { key: k },
        })
        .collect();
    let body = encode_body(&header, &borrowed);
    let sig = sk.sign(&signing_digest(&body)).to_bytes();
    encode_payload(&body, &sig, &proofs)
}
