mod common;

use std::collections::HashMap;

use common::{build_batch, test_key, OwnedOp};
use ed25519_dalek::SigningKey;
use plugport_core::accumulate::{apply, Outcome, Storage, StorageFull};
use plugport_core::hash::{hash, shard_id};
use plugport_core::refine::{decode_output, encode_output, refine, Reject};
use plugport_core::segments::{for_each_segment, join, segment_count, SEGMENT_LEN};
use plugport_core::tree::RefTree;

const SERVICE: u32 = 42;

#[derive(Default)]
struct MemStore(HashMap<Vec<u8>, Vec<u8>>);

impl Storage for MemStore {
    fn get(&self, key: &[u8]) -> Option<Vec<u8>> {
        self.0.get(key).cloned()
    }
    fn set(&mut self, key: &[u8], value: &[u8]) -> Result<(), StorageFull> {
        self.0.insert(key.to_vec(), value.to_vec());
        Ok(())
    }
}

fn put(k: &str, v: &str) -> OwnedOp {
    OwnedOp::Put(k.as_bytes().to_vec(), v.as_bytes().to_vec())
}

fn del(k: &str) -> OwnedOp {
    OwnedOp::Delete(k.as_bytes().to_vec())
}

fn run(store: &mut MemStore, payload: &[u8]) -> Outcome {
    let result = refine(SERVICE, payload).map(|(a, _)| a);
    apply(store, &encode_output(&result))
}

#[test]
fn three_batches_commit_in_order() {
    let sk = test_key();
    let shard = shard_id("users");
    let mut tree = RefTree::new();
    let mut store = MemStore::default();

    let b1 = build_batch(&sk, SERVICE, shard, 1, &mut tree, &[put("doc:users:1", "{\"name\":\"Alice\"}"), put("doc:users:2", "{\"name\":\"Bob\"}")]);
    let b2 = build_batch(&sk, SERVICE, shard, 2, &mut tree, &[put("doc:users:1", "{\"name\":\"Alicia\"}"), del("doc:users:2")]);
    let b3 = build_batch(&sk, SERVICE, shard, 3, &mut tree, &[put("idx:users:name:Alicia\x1f1", "")]);

    for (i, b) in [&b1, &b2, &b3].into_iter().enumerate() {
        match run(&mut store, b) {
            Outcome::Committed { seq, .. } => assert_eq!(seq, i as u64 + 1),
            other => panic!("batch {}: {other:?}", i + 1),
        }
    }
    // Retrying an already committed batch is harmless.
    assert_eq!(run(&mut store, &b2), Outcome::WrongSeq { expected: 4, got: 2 });
}

#[test]
fn out_of_order_batch_is_ignored() {
    let sk = test_key();
    let shard = shard_id("orders");
    let mut tree = RefTree::new();
    let mut store = MemStore::default();
    let _b1 = build_batch(&sk, SERVICE, shard, 1, &mut tree, &[put("a", "1")]);
    let b2 = build_batch(&sk, SERVICE, shard, 2, &mut tree, &[put("b", "2")]);
    assert_eq!(run(&mut store, &b2), Outcome::WrongSeq { expected: 1, got: 2 });
}

#[test]
fn shards_are_namespaced_by_signer() {
    use plugport_core::accumulate::{shard_key, ShardState};
    let owner = test_key();
    let other = SigningKey::from_bytes(&[9u8; 32]);
    let shard = shard_id("users");
    let mut store = MemStore::default();

    // Someone else writing the same shard name first doesn't take it over.
    let mut squat_tree = RefTree::new();
    let s1 = build_batch(&other, SERVICE, shard, 1, &mut squat_tree, &[put("a", "pwned")]);
    assert!(matches!(run(&mut store, &s1), Outcome::Committed { .. }));

    let mut tree = RefTree::new();
    let b1 = build_batch(&owner, SERVICE, shard, 1, &mut tree, &[put("a", "1")]);
    assert!(matches!(run(&mut store, &b1), Outcome::Committed { .. }));

    // A batch from the other key that follows the owner's state lands in the
    // other key's namespace, where it doesn't fit.
    let mut forged_tree = tree.clone();
    let s2 = build_batch(&other, SERVICE, shard, 2, &mut forged_tree, &[put("a", "pwned")]);
    assert_eq!(run(&mut store, &s2), Outcome::PrevRootMismatch);

    let owned = ShardState::decode(&store.0[&shard_key(&owner.verifying_key().to_bytes(), &shard)]).unwrap();
    assert_eq!((owned.seq, owned.root), (1, tree.root()));
    let squatted = ShardState::decode(&store.0[&shard_key(&other.verifying_key().to_bytes(), &shard)]).unwrap();
    assert_eq!((squatted.seq, squatted.root), (1, squat_tree.root()));
}

#[test]
fn tampered_value_fails_signature() {
    let sk = test_key();
    let mut tree = RefTree::new();
    let mut payload = build_batch(&sk, SERVICE, shard_id("s"), 1, &mut tree, &[put("key", "value")]);
    let at = payload.windows(5).position(|w| w == b"value").unwrap();
    payload[at] = b'V';
    assert_eq!(refine(SERVICE, &payload).unwrap_err(), Reject::BadSignature);
}

#[test]
fn wrong_service_is_rejected() {
    let sk = test_key();
    let mut tree = RefTree::new();
    let payload = build_batch(&sk, SERVICE, shard_id("s"), 1, &mut tree, &[put("k", "v")]);
    assert_eq!(refine(SERVICE + 1, &payload).unwrap_err(), Reject::WrongService);
}

#[test]
fn claimed_root_must_match() {
    use ed25519_dalek::Signer;
    use plugport_core::batch::{encode_body, encode_payload, signing_digest, Header, Op};
    let sk = test_key();
    let tree = RefTree::new();
    let header = Header {
        service_id: SERVICE,
        shard: shard_id("s"),
        seq: 1,
        prev_root: tree.root(),
        new_root: hash(b"not the real root"),
        signer: sk.verifying_key().to_bytes(),
    };
    let body = encode_body(&header, &[Op::Put { key: b"k", value: b"v" }]);
    let sig = sk.sign(&signing_digest(&body)).to_bytes();
    let payload = encode_payload(&body, &sig, &[tree.prove(&hash(b"k"))]);
    assert_eq!(refine(SERVICE, &payload).unwrap_err(), Reject::RootMismatch);
}

#[test]
fn rejected_output_round_trips_and_is_ignored() {
    let out = encode_output(&Err(Reject::BadSignature));
    assert_eq!(decode_output(&out), Err(Some(Reject::BadSignature as u8)));
    let mut store = MemStore::default();
    assert_eq!(apply(&mut store, &out), Outcome::RefineRejected(Some(3)));
    assert!(store.0.is_empty());
}

#[test]
fn record_survives_segmentation() {
    let sk = test_key();
    let mut tree = RefTree::new();
    let big = "x".repeat(10_000);
    let payload = build_batch(&sk, SERVICE, shard_id("s"), 1, &mut tree, &[put("big", &big), put("small", "y")]);
    let (accepted, record) = refine(SERVICE, &payload).unwrap();
    let mut segs: Vec<[u8; SEGMENT_LEN]> = Vec::new();
    for_each_segment::<()>(record, |s| {
        segs.push(*s);
        Ok(())
    })
    .unwrap();
    assert_eq!(segs.len(), segment_count(record.len()));
    assert_eq!(segs.len() as u32, accepted.segment_count);
    assert_eq!(join(&segs, &accepted.record_hash).unwrap(), record);
}

#[test]
fn segment_count_boundaries() {
    assert_eq!(segment_count(0), 1);
    assert_eq!(segment_count(SEGMENT_LEN - 4), 1);
    assert_eq!(segment_count(SEGMENT_LEN - 3), 2);
}
