//! PlugPort on JAM: the service's logic as pure functions.
//!
//! Nothing here depends on JAM. `plugport-service` wraps these functions in
//! the JAM entry points; tests and tools call them directly. The byte formats
//! are specified in `docs/03-data-formats.md`.

#![cfg_attr(not(feature = "std"), no_std)]

extern crate alloc;

pub mod accumulate;
pub mod batch;
pub mod codec;
pub mod envelope;
pub mod hash;
pub mod refine;
pub mod segments;
pub mod smt;

#[cfg(any(test, feature = "std"))]
pub mod tree;

pub use hash::{Hash, ZERO};
