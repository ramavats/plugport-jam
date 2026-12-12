//! The write batch carried in a work item payload.

use alloc::vec::Vec;

use crate::codec::{DecodeError, Reader, Writer};
use crate::hash::{hash_parts, Hash, BATCH_DOMAIN};
use crate::smt::Proof;

pub const MAGIC: &[u8; 4] = b"PPJ1";
pub const VERSION: u8 = 1;

pub const MAX_KEY_LEN: usize = 1024;
pub const MAX_VALUE_LEN: usize = 1024 * 1024;
pub const MAX_OPS: usize = 4096;
pub const MAX_RECORD_LEN: usize = 8 * 1024 * 1024;

pub const OP_PUT: u8 = 0;
pub const OP_DELETE: u8 = 1;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Op<'a> {
    Put { key: &'a [u8], value: &'a [u8] },
    Delete { key: &'a [u8] },
}

impl Op<'_> {
    pub fn key(&self) -> &[u8] {
        match self {
            Op::Put { key, .. } | Op::Delete { key } => key,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Header {
    pub service_id: u32,
    pub shard: Hash,
    pub seq: u64,
    pub prev_root: Hash,
    pub new_root: Hash,
    pub signer: [u8; 32],
}

#[derive(Debug)]
pub struct Batch<'a> {
    pub header: Header,
    pub ops: Vec<Op<'a>>,
    /// `body` = header and ops, the signed bytes.
    pub body: &'a [u8],
    pub signature: [u8; 64],
    pub proofs: Vec<Proof>,
    /// `body ‖ signature`, the bytes exported to DA.
    pub record: &'a [u8],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BatchError {
    Malformed,
    LimitExceeded,
}

impl From<DecodeError> for BatchError {
    fn from(_: DecodeError) -> Self {
        BatchError::Malformed
    }
}

pub fn signing_digest(body: &[u8]) -> Hash {
    hash_parts(&[BATCH_DOMAIN, body])
}

fn encode_header(w: &mut Writer, h: &Header, op_count: u32) {
    w.raw(MAGIC)
        .u8(VERSION)
        .u32(h.service_id)
        .raw(&h.shard)
        .u64(h.seq)
        .raw(&h.prev_root)
        .raw(&h.new_root)
        .raw(&h.signer)
        .u32(op_count);
}

/// The signed body for a header and ops.
pub fn encode_body(header: &Header, ops: &[Op]) -> Vec<u8> {
    let mut w = Writer::new();
    encode_header(&mut w, header, ops.len() as u32);
    for op in ops {
        match op {
            Op::Put { key, value } => {
                w.u8(OP_PUT).bytes(key).bytes(value);
            }
            Op::Delete { key } => {
                w.u8(OP_DELETE).bytes(key);
            }
        }
    }
    w.finish()
}

/// The full payload: body, signature, proofs.
pub fn encode_payload(body: &[u8], signature: &[u8; 64], proofs: &[Proof]) -> Vec<u8> {
    let mut w = Writer::new();
    w.raw(body).raw(signature);
    for p in proofs {
        p.encode(&mut w);
    }
    w.finish()
}

impl<'a> Batch<'a> {
    pub fn decode(payload: &'a [u8]) -> Result<Self, BatchError> {
        let mut r = Reader::new(payload);
        if r.take(4)? != MAGIC || r.u8()? != VERSION {
            return Err(BatchError::Malformed);
        }
        let header = Header {
            service_id: r.u32()?,
            shard: r.array()?,
            seq: r.u64()?,
            prev_root: r.array()?,
            new_root: r.array()?,
            signer: r.array()?,
        };
        let op_count = r.u32()? as usize;
        if op_count > MAX_OPS {
            return Err(BatchError::LimitExceeded);
        }
        let mut ops = Vec::with_capacity(op_count);
        for _ in 0..op_count {
            let tag = r.u8()?;
            let key = r.bytes(MAX_KEY_LEN).map_err(|_| BatchError::LimitExceeded)?;
            ops.push(match tag {
                OP_PUT => Op::Put { key, value: r.bytes(MAX_VALUE_LEN).map_err(|_| BatchError::LimitExceeded)? },
                OP_DELETE => Op::Delete { key },
                _ => return Err(BatchError::Malformed),
            });
        }
        let body_end = r.pos();
        let signature: [u8; 64] = r.array()?;
        let record_end = r.pos();
        if record_end > MAX_RECORD_LEN {
            return Err(BatchError::LimitExceeded);
        }
        let mut proofs = Vec::with_capacity(op_count);
        for _ in 0..op_count {
            proofs.push(Proof::decode(&mut r)?);
        }
        if r.remaining() != 0 {
            return Err(BatchError::Malformed);
        }
        Ok(Batch {
            header,
            ops,
            body: &payload[..body_end],
            signature,
            proofs,
            record: &payload[..record_end],
        })
    }
}
