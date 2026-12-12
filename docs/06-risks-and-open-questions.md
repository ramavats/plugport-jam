# 06 · Risks and open questions

## Risks

| Risk | Impact | What we do about it |
|---|---|---|
| JAM mainnet timing is uncertain. A public testnet has run since early 2026, but no mainnet date is announced | Nothing ships to real users until it exists | Keep Monad as the production backend; JAM is a second backend behind `KVAdapter` |
| The service SDK is young. `jam-pvm-common` is at 0.2 and codecs have changed between versions | Rewrites of the service wrapper | Keep all logic in `plugport-core`, which has no JAM dependency. The wrapper is about 100 lines |
| No stable work-package submission API for builders | The submitter may change per node implementation | The submitter is an interface in the adapter |
| Work packages are capped at about 200 KiB in practice | Phase 1 batches are small; a single write over ~180 KiB is refused, against PlugPort's 1 MiB document limit | Move batch data into extrinsics, which count against the larger `max_input` limit |
| Refine gas budget | Measured: a full 180 KiB batch uses under 10% of it | Not a constraint for now; re-measure as the tree grows |
| Host tests can't catch PVM-only failures (stack size, heap, panics) | A batch that passes every test can still panic in refine | Run `diag-package.ts` against a local testnet after any change to the service or its dependencies |
| Cross-shard atomicity is lost | A `batchWrite` that touches two shards could half-apply | Phase 0 uses one shard per adapter. Phase 2 makes sure each `DocumentStore` operation stays within one shard (docs, indexes and metadata of a collection share a shard) |
| DA expiry with too few replicas | Data loss | Two replicas minimum; snapshot batches in phase 4 |
| Audience mismatch: PlugPort users are EVM developers | Low adoption on JAM | Target the Polkadot/JAM ecosystem for this backend; keep Monad for EVM users |

## Open questions

1. **Shard naming and ownership.** First-writer claim is simple but can be squatted. Derive shard ids from the owner's key, or keep an admin-managed registry?
2. **Which shard holds collection metadata?** PlugPort writes `meta:` keys that are not tied to a single collection. These need a home that doesn't break atomicity for collection create and drop.
3. **Who runs replicas besides PlugPort?** Third-party replicas strengthen the durability story but need an incentive.
4. **Coretime source.** Bulk coretime for steady load, on-demand for bursts, or a mix?
5. **Do private collections go to JAM at all in the first release?** Everything in DA is public. Safer to start with public collections only.
6. **Consumer service.** Which second JAM service makes the best demo of importing PlugPort data: an oracle, an index, or an analytics job?

## Facts to re-check before phase 1

These come from the Gray Paper and SDK docs at the time of writing and may change:

- `SEGMENT_LEN = 4104` (confirmed in `jam-types` 0.2.0).
- About 28-day retention for exported segments.
- 6-second slots.
- Maximum exports per work package and maximum work-package size.
- Refine and accumulate gas limits.
