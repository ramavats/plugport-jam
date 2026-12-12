//! Carrying a batch in work-item extrinsics instead of the payload.
//!
//! A work package is limited to about 200 KiB, but a work item's extrinsics
//! can carry far more (`max_input`, about 13.8 MB on PolkaJAM v0.2.0). A large
//! batch is sent as a 12-byte envelope payload, with the batch bytes split
//! across the item's extrinsics in order. JAM checks each extrinsic against
//! the hash the package declares, so refine only has to reassemble them.
//!
//! The batch format itself is unchanged: after reassembly, refine sees exactly
//! the bytes it would have seen inline.

use alloc::borrow::Cow;
use alloc::vec::Vec;

use crate::refine::Reject;

pub const MAGIC: &[u8; 4] = b"PPX1";
pub const ENVELOPE_LEN: usize = 12;
/// Upper bound on reassembled batch size, checked before allocating.
pub const MAX_ASSEMBLED: usize = 16 * 1024 * 1024;

/// `PPX1 ‖ u32 extrinsic_count ‖ u32 total_len`.
pub fn encode(extrinsic_count: u32, total_len: u32) -> [u8; ENVELOPE_LEN] {
    let mut out = [0u8; ENVELOPE_LEN];
    out[..4].copy_from_slice(MAGIC);
    out[4..8].copy_from_slice(&extrinsic_count.to_le_bytes());
    out[8..].copy_from_slice(&total_len.to_le_bytes());
    out
}

/// The batch bytes for a work item: the payload itself, or, for an envelope,
/// the item's extrinsics joined in order. `fetch(i)` returns extrinsic `i`.
pub fn assemble<'a>(payload: &'a [u8], mut fetch: impl FnMut(usize) -> Option<Vec<u8>>) -> Result<Cow<'a, [u8]>, Reject> {
    if !payload.starts_with(MAGIC) {
        return Ok(Cow::Borrowed(payload));
    }
    if payload.len() != ENVELOPE_LEN {
        return Err(Reject::Malformed);
    }
    let count = u32::from_le_bytes(payload[4..8].try_into().unwrap()) as usize;
    let total = u32::from_le_bytes(payload[8..12].try_into().unwrap()) as usize;
    if total > MAX_ASSEMBLED {
        return Err(Reject::LimitExceeded);
    }
    let mut out = Vec::with_capacity(total);
    for i in 0..count {
        let chunk = fetch(i).ok_or(Reject::Malformed)?;
        if out.len() + chunk.len() > total {
            return Err(Reject::Malformed);
        }
        out.extend_from_slice(&chunk);
    }
    if out.len() != total {
        return Err(Reject::Malformed);
    }
    Ok(Cow::Owned(out))
}
