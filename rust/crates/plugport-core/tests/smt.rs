mod common;

use common::Rng;
use plugport_core::hash::hash;
use plugport_core::smt::{apply_delete, apply_put, verify, Neighbor, Proof, ProofError, Terminal};
use plugport_core::tree::RefTree;
use plugport_core::ZERO;

fn kh(i: u64) -> [u8; 32] {
    hash(&i.to_le_bytes())
}

#[test]
fn empty_tree_root_is_zero() {
    assert_eq!(RefTree::new().root(), ZERO);
}

#[test]
fn random_puts_updates_and_deletes_match_reference_tree() {
    for seed in 1..=20u64 {
        let mut rng = Rng(seed.wrapping_mul(0x9E37_79B9_7F4A_7C15));
        let mut tree = RefTree::new();
        let mut live: Vec<u64> = Vec::new();
        let mut root = ZERO;
        for step in 0..300 {
            let delete = !live.is_empty() && rng.below(3) == 0;
            if delete {
                let idx = rng.below(live.len() as u64) as usize;
                let k = kh(live.swap_remove(idx));
                let proof = tree.prove(&k);
                root = apply_delete(&root, &k, &proof).unwrap_or_else(|e| panic!("seed {seed} step {step}: {e:?}"));
                tree.remove(&k);
            } else {
                // Reuse keys sometimes so updates are exercised.
                let id = rng.below(200);
                let k = kh(id);
                let v = hash(&rng.next().to_le_bytes());
                let proof = tree.prove(&k);
                root = apply_put(&root, &k, &v, &proof).unwrap_or_else(|e| panic!("seed {seed} step {step}: {e:?}"));
                tree.insert(k, v);
                if !live.contains(&id) {
                    live.push(id);
                }
            }
            assert_eq!(root, tree.root(), "seed {seed} step {step}");
        }
    }
}

#[test]
fn root_is_independent_of_insertion_order() {
    let mut a = RefTree::new();
    let mut b = RefTree::new();
    let mut ra = ZERO;
    let mut rb = ZERO;
    for i in 0..50 {
        let k = kh(i);
        ra = apply_put(&ra, &k, &k, &a.prove(&k)).unwrap();
        a.insert(k, k);
    }
    for i in (0..50).rev() {
        let k = kh(i);
        rb = apply_put(&rb, &k, &k, &b.prove(&k)).unwrap();
        b.insert(k, k);
    }
    assert_eq!(ra, rb);
}

#[test]
fn deleting_everything_returns_to_zero() {
    let mut tree = RefTree::new();
    let mut root = ZERO;
    for i in 0..40 {
        let k = kh(i);
        root = apply_put(&root, &k, &k, &tree.prove(&k)).unwrap();
        tree.insert(k, k);
    }
    for i in 0..40 {
        let k = kh(i);
        root = apply_delete(&root, &k, &tree.prove(&k)).unwrap();
        tree.remove(&k);
    }
    assert_eq!(root, ZERO);
}

#[test]
fn proof_encoding_round_trips() {
    let mut tree = RefTree::new();
    for i in 0..30 {
        tree.insert(kh(i), kh(i + 100));
    }
    for i in 0..40 {
        let p = tree.prove(&kh(i));
        let mut w = plugport_core::codec::Writer::new();
        p.encode(&mut w);
        let bytes = w.finish();
        let mut r = plugport_core::codec::Reader::new(&bytes);
        assert_eq!(Proof::decode(&mut r).unwrap(), p);
        assert_eq!(r.remaining(), 0);
    }
}

#[test]
fn rejects_empty_slot_claimed_deeper_than_it_is() {
    // A small tree has empty slots, and a prover could try to claim one of
    // them one level deeper with an extra zero sibling.
    let mut tree = RefTree::new();
    for i in 0..10 {
        tree.insert(kh(i), kh(i));
    }
    let root = tree.root();
    // Find a key whose honest proof ends in an empty slot.
    let target = (100..2000).map(kh).find(|k| matches!(tree.prove(k).terminal, Terminal::Empty)).unwrap();
    let mut forged = tree.prove(&target);
    forged.siblings.push(ZERO);
    assert_eq!(verify(&root, &target, &forged), Err(ProofError::Invalid));
    assert!(apply_put(&root, &target, &target, &forged).is_err());
}

#[test]
fn rejects_wrong_neighbor_on_delete() {
    let mut tree = RefTree::new();
    for i in 0..10 {
        tree.insert(kh(i), kh(i));
    }
    let root = tree.root();
    let k = kh(3);
    let mut p = tree.prove(&k);
    // Swap the neighbor kind: a leaf claimed as internal or vice versa must fail.
    p.neighbor = match p.neighbor {
        Neighbor::Leaf { kh, vh } => Neighbor::Internal { left: kh, right: vh },
        Neighbor::Internal { left, right } => Neighbor::Leaf { kh: left, vh: right },
        Neighbor::None => unreachable!(),
    };
    assert_eq!(apply_delete(&root, &k, &p), Err(ProofError::Invalid));
}

#[test]
fn rejects_delete_of_absent_key() {
    let mut tree = RefTree::new();
    for i in 0..10 {
        tree.insert(kh(i), kh(i));
    }
    let k = kh(999);
    assert!(apply_delete(&tree.root(), &k, &tree.prove(&k)).is_err());
}

#[test]
fn rejects_proof_against_wrong_root() {
    let mut tree = RefTree::new();
    tree.insert(kh(1), kh(1));
    let k = kh(2);
    let p = tree.prove(&k);
    assert_eq!(verify(&kh(77), &k, &p), Err(ProofError::RootMismatch));
}
