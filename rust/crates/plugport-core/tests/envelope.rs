mod common;

use common::{build_batch, test_key, OwnedOp};
use plugport_core::envelope::{assemble, encode};
use plugport_core::hash::shard_id;
use plugport_core::refine::{refine, Reject};
use plugport_core::tree::RefTree;

const SERVICE: u32 = 42;

fn big_batch() -> Vec<u8> {
    let mut tree = RefTree::new();
    let ops: Vec<OwnedOp> = (0..20).map(|i| OwnedOp::Put(format!("doc:big:{i}").into_bytes(), vec![i as u8; 50_000])).collect();
    build_batch(&test_key(), SERVICE, shard_id("big"), 1, &mut tree, &ops)
}

#[test]
fn inline_payload_passes_through() {
    let p = big_batch();
    let got = assemble(&p, |_| panic!("no extrinsics should be read")).unwrap();
    assert_eq!(&*got, &p[..]);
}

#[test]
fn batch_split_across_extrinsics_refines_identically() {
    let p = big_batch();
    let chunks: Vec<Vec<u8>> = p.chunks(256 * 1024).map(<[u8]>::to_vec).collect();
    let env = encode(chunks.len() as u32, p.len() as u32);
    let got = assemble(&env, |i| chunks.get(i).cloned()).unwrap();
    assert_eq!(&*got, &p[..]);
    let (inline, _) = refine(SERVICE, &p).unwrap();
    let (split, _) = refine(SERVICE, &got).unwrap();
    assert_eq!(inline, split);
}

#[test]
fn missing_or_extra_bytes_are_malformed() {
    let p = big_batch();
    let chunks: Vec<Vec<u8>> = p.chunks(256 * 1024).map(<[u8]>::to_vec).collect();
    // Claims one more extrinsic than exists.
    let env = encode(chunks.len() as u32 + 1, p.len() as u32);
    assert_eq!(assemble(&env, |i| chunks.get(i).cloned()).unwrap_err(), Reject::Malformed);
    // Total shorter than the data.
    let env = encode(chunks.len() as u32, p.len() as u32 - 1);
    assert_eq!(assemble(&env, |i| chunks.get(i).cloned()).unwrap_err(), Reject::Malformed);
    // Oversized claim is refused before allocating.
    let env = encode(1, u32::MAX);
    assert_eq!(assemble(&env, |_| None).unwrap_err(), Reject::LimitExceeded);
}
