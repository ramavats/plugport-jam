# 05 · Operations and economics

## Cost model

On Monad, cost scales with bytes written to contract storage and is paid in gas per write by the gas-station wallet. On JAM it splits in two:

| Cost | Driver | Paid how |
|---|---|---|
| Coretime | Refine compute and DA bandwidth per work package | Bought in advance (bulk or on-demand coretime). Fixed per core per period, regardless of how full the packages are |
| Service balance | Bytes in service state | A deposit the service account must hold. About 104 bytes per shard here |

Consequences:

- PlugPort's natural position is an aggregator: one core's worth of coretime spread across many tenants. Unit cost falls as utilization rises.
- Idle shards cost nothing ongoing apart from their 104-byte state entry.
- The main unknown is how many ops fit into a core's refine budget per slot. Phase 1 measures this; batch limits and pricing come from those numbers, not guesses.

## Latency

A JAM slot is 6 seconds. A write in `ack: anchored` mode waits for: the batch to close (up to one slot), guarantee and availability, then accumulation in a following block. Expect several slots. `ack: local` returns in milliseconds and anchors in the background.

## DA expiry and replicas

- Exported segments are retained for about 28 days. A replica that falls further behind than that cannot catch up from DA alone and must take a snapshot from a peer.
- Run at least two replicas per environment from day one, in different regions.
- Phase 4's snapshot batches re-export compacted state so DA alone is enough to rebuild. Cost is proportional to shard size every expiry period, so it's an opt-in per shard.

## What to monitor

| Signal | Why |
|---|---|
| Pending batches per shard and age of the oldest | Batches not anchoring means a stuck submitter or rejected batches |
| Refine rejections by code | Code 4 or 5 means a builder bug; 3 means a key problem |
| Gap between replica `seq` and on-chain `seq` per shard | Replica health |
| Coretime remaining and renewal dates | Running out stops all writes |
| Service balance against the minimum | State growth can make `set_storage` fail with `StorageFull` |
| Refine gas used per batch | Early warning before batches start failing on limits |

This replaces the gas-station MON balance alarm listed in the prod `NEXT_STEPS.md`.

## Runbooks to write in phase 2

- Rotating the batch-signing key.
- Restoring a replica from a peer snapshot.
- Re-submitting a stuck batch.
- Renewing coretime.
