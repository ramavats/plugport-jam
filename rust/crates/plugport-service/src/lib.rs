//! `plugport-kv`: the JAM service.
//!
//! A thin wrapper. All decisions are made in `plugport-core`; this file only
//! moves bytes between the JAM host calls and those functions.

#![no_std]

extern crate alloc;

use alloc::vec::Vec;

use jam_pvm_common::{accumulate as acc, declare_service, refine as rf, Service};
use jam_types::{AccumulateItem, CoreIndex, Hash, ServiceId, Slot, WorkOutput, WorkPackageHash, WorkPayload};
use plugport_core::accumulate::{apply, Outcome, Storage, StorageFull};
use plugport_core::refine::{encode_output, refine, Reject};
use plugport_core::segments::{for_each_segment, SEGMENT_LEN};

// ed25519 point arithmetic uses large stack frames; the PVM default stack
// is too small for it and refine panics on the first signature check.
#[cfg(target_env = "polkavm")]
polkavm_derive::min_stack_size!(512 * 1024);

// The core crate duplicates the segment size so it can stay JAM-free.
const _: () = assert!(SEGMENT_LEN == jam_types::SEGMENT_LEN);

pub struct PlugPortKv;
declare_service!(PlugPortKv);

/// Service storage through the accumulate host calls.
struct HostStorage;

impl Storage for HostStorage {
    fn get(&self, key: &[u8]) -> Option<Vec<u8>> {
        acc::get_storage(key)
    }

    fn set(&mut self, key: &[u8], value: &[u8]) -> Result<(), StorageFull> {
        acc::set_storage(key, value).map(|_| ()).map_err(|_| StorageFull)
    }
}

impl Service for PlugPortKv {
    fn refine(
        _core_index: CoreIndex,
        _item_index: usize,
        service_id: ServiceId,
        payload: WorkPayload,
        _package_hash: WorkPackageHash,
    ) -> WorkOutput {
        let result = refine(service_id, &payload).and_then(|(accepted, record)| {
            // The builder declared `accepted.segment_count` exports for this
            // work item; JAM treats a different count as an error.
            for_each_segment(record, |seg| rf::export_slice(seg).map(|_| ()))
                .map_err(|_| Reject::ExportFailed)?;
            Ok(accepted)
        });
        WorkOutput::from(encode_output(&result))
    }

    fn accumulate(_slot: Slot, _service_id: ServiceId, _item_count: usize) -> Option<Hash> {
        let mut store = HostStorage;
        let mut last_committed = None;
        for item in acc::accumulate_items() {
            let AccumulateItem::WorkItem(record) = item else {
                continue; // transfers carry no batches
            };
            let Ok(output) = &record.result else {
                continue; // refine panicked, ran out of gas, or exported the wrong count
            };
            if let Outcome::Committed { record_hash, .. } = apply(&mut store, output) {
                last_committed = Some(record_hash);
                // Keep this commit even if a later item runs out of gas.
                acc::checkpoint();
            }
        }
        last_committed
    }
}
