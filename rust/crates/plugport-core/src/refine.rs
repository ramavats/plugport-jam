//! Refine: verify a batch and compute its state transition.
//!
//! Pure: the caller (the JAM service) exports the record's segments and
//! returns the encoded output.

use ed25519_dalek::{Signature, VerifyingKey};

use crate::batch::{signing_digest, Batch, BatchError, Op};
use crate::codec::{Reader, Writer};
use crate::hash::{hash, Hash};
use crate::segments::segment_count;
use crate::smt::{apply_delete, apply_put, ProofError};

pub const OUTPUT_VERSION: u8 = 1;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Reject {
    Malformed = 1,
    WrongService = 2,
    BadSignature = 3,
    InvalidProof = 4,
    RootMismatch = 5,
    LimitExceeded = 6,
    ExportFailed = 7,
}

impl From<BatchError> for Reject {
    fn from(e: BatchError) -> Self {
        match e {
            BatchError::Malformed => Reject::Malformed,
            BatchError::LimitExceeded => Reject::LimitExceeded,
        }
    }
}

impl From<ProofError> for Reject {
    fn from(_: ProofError) -> Self {
        Reject::InvalidProof
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Accepted {
    pub shard: Hash,
    pub seq: u64,
    pub prev_root: Hash,
    pub new_root: Hash,
    pub signer: [u8; 32],
    pub record_hash: Hash,
    pub op_count: u32,
    pub segment_count: u32,
}

/// Verify `payload` for `service_id`. On success, also returns the record to export.
pub fn refine(service_id: u32, payload: &[u8]) -> Result<(Accepted, &[u8]), Reject> {
    let batch = Batch::decode(payload)?;
    let h = &batch.header;
    if h.service_id != service_id {
        return Err(Reject::WrongService);
    }

    // Signature before the expensive part.
    let key = VerifyingKey::from_bytes(&h.signer).map_err(|_| Reject::BadSignature)?;
    let sig = Signature::from_bytes(&batch.signature);
    key.verify_strict(&signing_digest(batch.body), &sig).map_err(|_| Reject::BadSignature)?;

    let mut root = h.prev_root;
    for (op, proof) in batch.ops.iter().zip(batch.proofs.iter()) {
        let kh = hash(op.key());
        root = match op {
            Op::Put { value, .. } => apply_put(&root, &kh, &hash(value), proof)?,
            Op::Delete { .. } => apply_delete(&root, &kh, proof)?,
        };
    }
    if root != h.new_root {
        return Err(Reject::RootMismatch);
    }

    Ok((
        Accepted {
            shard: h.shard,
            seq: h.seq,
            prev_root: h.prev_root,
            new_root: root,
            signer: h.signer,
            record_hash: hash(batch.record),
            op_count: batch.ops.len() as u32,
            segment_count: segment_count(batch.record.len()) as u32,
        },
        batch.record,
    ))
}

pub fn encode_output(result: &Result<Accepted, Reject>) -> alloc::vec::Vec<u8> {
    let mut w = Writer::new();
    w.u8(OUTPUT_VERSION);
    match result {
        Err(code) => {
            w.u8(*code as u8);
        }
        Ok(a) => {
            w.u8(0)
                .raw(&a.shard)
                .u64(a.seq)
                .raw(&a.prev_root)
                .raw(&a.new_root)
                .raw(&a.signer)
                .raw(&a.record_hash)
                .u32(a.op_count)
                .u32(a.segment_count);
        }
    }
    w.finish()
}

/// Decode a refine output. `Err(None)` means unreadable.
pub fn decode_output(bytes: &[u8]) -> Result<Accepted, Option<u8>> {
    let mut r = Reader::new(bytes);
    if r.u8().map_err(|_| None)? != OUTPUT_VERSION {
        return Err(None);
    }
    let status = r.u8().map_err(|_| None)?;
    if status != 0 {
        return Err(Some(status));
    }
    let read = |r: &mut Reader| -> Result<Accepted, crate::codec::DecodeError> {
        Ok(Accepted {
            shard: r.array()?,
            seq: r.u64()?,
            prev_root: r.array()?,
            new_root: r.array()?,
            signer: r.array()?,
            record_hash: r.array()?,
            op_count: r.u32()?,
            segment_count: r.u32()?,
        })
    };
    let a = read(&mut r).map_err(|_| None)?;
    if r.remaining() != 0 {
        return Err(None);
    }
    Ok(a)
}
