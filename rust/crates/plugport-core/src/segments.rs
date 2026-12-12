//! Splitting a record into DA segments and joining it back.

use alloc::vec::Vec;

use crate::hash::{hash, Hash};

/// `jam_types::SEGMENT_LEN`. Duplicated here so this crate has no JAM dependency;
/// `plugport-service` asserts the two agree.
pub const SEGMENT_LEN: usize = 4104;

pub fn segment_count(record_len: usize) -> usize {
    (4 + record_len).div_ceil(SEGMENT_LEN)
}

/// Call `f` with each 4104-byte segment of `u32(len) ‖ record ‖ padding`, in order,
/// without building the whole stream.
pub fn for_each_segment<E>(record: &[u8], mut f: impl FnMut(&[u8; SEGMENT_LEN]) -> Result<(), E>) -> Result<(), E> {
    let mut seg = [0u8; SEGMENT_LEN];
    seg[..4].copy_from_slice(&(record.len() as u32).to_le_bytes());
    // The first segment carries the length prefix, so it holds 4 fewer record bytes.
    let first = record.len().min(SEGMENT_LEN - 4);
    seg[4..4 + first].copy_from_slice(&record[..first]);
    f(&seg)?;
    for chunk in record[first..].chunks(SEGMENT_LEN) {
        seg.fill(0);
        seg[..chunk.len()].copy_from_slice(chunk);
        f(&seg)?;
    }
    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
pub enum JoinError {
    Truncated,
    HashMismatch,
}

/// Reassemble a record from its segments and check it against `record_hash`.
pub fn join(segments: &[[u8; SEGMENT_LEN]], record_hash: &Hash) -> Result<Vec<u8>, JoinError> {
    let stream: Vec<u8> = segments.iter().flat_map(|s| s.iter().copied()).collect();
    if stream.len() < 4 {
        return Err(JoinError::Truncated);
    }
    let len = u32::from_le_bytes(stream[..4].try_into().unwrap()) as usize;
    if stream.len() < 4 + len {
        return Err(JoinError::Truncated);
    }
    let record = stream[4..4 + len].to_vec();
    if hash(&record) != *record_hash {
        return Err(JoinError::HashMismatch);
    }
    Ok(record)
}
