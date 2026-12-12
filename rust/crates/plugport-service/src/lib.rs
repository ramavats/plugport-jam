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
use plugport_core::envelope;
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
        item_index: usize,
        service_id: ServiceId,
        payload: WorkPayload,
        _package_hash: WorkPackageHash,
    ) -> WorkOutput {
        let mut exported: usize = 0;
        // Large batches arrive in the item's extrinsics behind a small envelope.
        let result = envelope::assemble(&payload, rf::extrinsic).and_then(|bytes| {
            let (accepted, record) = refine(service_id, &bytes)?;
            // The builder declared `accepted.segment_count` exports for this
            // work item; JAM treats a different count as an error.
            for_each_segment(record, |seg| {
                rf::export_slice(seg).map(|_| exported += 1)
            })
            .map_err(|_| Reject::ExportFailed)?;
            Ok(accepted)
        });
        if result.is_err() {
            // Pad to the declared export count with empty segments. Otherwise
            // JAM reports `BadExports` and our rejection code never reaches
            // the work report, where operators and the adapter can read it.
            if let Some(item) = rf::work_item_summary(item_index) {
                let empty = [0u8; SEGMENT_LEN];
                while exported < item.export_count as usize && rf::export_slice(&empty).is_ok() {
                    exported += 1;
                }
            }
        }
        WorkOutput::from(encode_output(&result))
    }

    fn accumulate(_slot: Slot, _service_id: ServiceId, _item_count: usize) -> Option<Hash> {
        #[cfg(feature = "gas-log")]
        let entry_gas = acc::gas();
        let mut store = HostStorage;
        let mut last_committed = None;
        for item in acc::accumulate_items() {
            let AccumulateItem::WorkItem(record) = item else {
                continue; // transfers carry no batches
            };
            let Ok(output) = &record.result else {
                continue; // refine panicked, ran out of gas, or exported the wrong count
            };
            #[cfg(feature = "gas-log")]
            let before = acc::gas();
            let outcome = apply(&mut store, output);
            #[cfg(feature = "gas-log")]
            let after_apply = acc::gas();
            if let Outcome::Committed { record_hash, .. } = outcome {
                last_committed = Some(record_hash);
                // Keep this commit even if a later item runs out of gas.
                acc::checkpoint();
            }
            #[cfg(feature = "gas-log")]
            {
                let after = acc::gas();
                jam_pvm_common::info!(
                    target = "plugport-gas",
                    "item committed={} apply={} checkpoint={}",
                    last_committed.is_some(),
                    before - after_apply,
                    after_apply - after
                );
            }
        }
        #[cfg(feature = "gas-log")]
        {
            let exit_gas = acc::gas();
            jam_pvm_common::info!(target = "plugport-gas", "accumulate items={} entry_gas={} exit_gas={} body={}", _item_count, entry_gas, exit_gas, entry_gas - exit_gas);
        }
        last_committed
    }
}
