# 01 · Architecture

## Goal

Keep everything PlugPort users touch (wire protocols, SDKs, dashboard, query engine) and replace the storage backend. Today a write becomes a Monad transaction that stores the full value in `PlugPortStore.sol`. On JAM, a write becomes part of a batch that is verified in-core, made available in JAM's DA layer, and committed on-chain as a 32-byte state root.

## The three storage tiers

| Tier | Holds | Lifetime | Cost |
|---|---|---|---|
| Service state (on-chain) | Per-shard `{seq, root, signer}` and little else | Permanent | High: every stored byte raises the service's minimum balance |
| JAM DA, exported segments | Encoded write batches | About 28 days, then dropped | Low: covered by coretime |
| Replicas (off-chain) | Full key-value data and the sparse Merkle tree | As long as someone keeps them | Operator infrastructure |

The on-chain root is the source of truth. Data in the other two tiers is only trusted if it hashes to that root. This means any replica, including one run by a third party, can serve reads that clients can check.

## Components

```text
 mongosh / psql / redis-cli / SDKs / HTTP
                 │
        ┌────────▼─────────┐
        │  PlugPort gateway │  unchanged: auth, protocols, query planner,
        │  (existing code)  │  DocumentStore, IndexManager, RoutingAdapter
        └────────┬─────────┘
                 │ KVAdapter (get/put/delete/scan/batchWrite)
        ┌────────▼─────────────────────────────────────┐
        │  JamAdapter (ts/packages/jam-adapter)          │
        │  ├─ Replica: sorted KV + sparse Merkle tree    │
        │  ├─ Batcher: groups writes per shard per slot  │
        │  ├─ Builder: witnesses, signs, encodes batch   │
        │  └─ Submitter: work package → JAM node         │
        └────────┬─────────────────────────────────────┘
                 │ work package (1 work item per shard batch)
   ┌─────────────▼──────────────────────────────────────────┐
   │ JAM                                                     │
   │  refine (in-core, per work item)                        │
   │   1. decode batch, verify gateway signature             │
   │   2. replay ops against witnesses: prev_root → new_root │
   │   3. export encoded ops as DA segments                  │
   │   4. output {shard, seq, prev_root, new_root, ...}      │
   │  accumulate (on-chain)                                  │
   │   5. check signer, seq and prev_root against state      │
   │   6. store {seq+1, new_root}                            │
   └─────────────────────────────────────────────────────────┘
                 │
        readers, indexers, other JAM services
        (import segments in their own refine, or read roots)
```

### Gateway (existing, unchanged)

`DocumentStore` already funnels writes through `KVAdapter.put`, `delete` and `batchWrite`, and the prod code uses `batchWrite` for atomic multi-key writes (`document-store.ts`). `RoutingAdapter` already chooses a backend per collection. So the JAM backend plugs in as one more `KVAdapter` and the rest of the server never knows.

### JamAdapter

- **Replica.** An in-memory sorted map (same semantics as `InMemoryKVStore`) plus a sparse Merkle tree over the same keys. Reads are served from here. It keeps two layers: *anchored* state (matches an accumulated root) and *pending* writes on top.
- **Batcher.** Collects writes per shard and closes a batch every slot (6 s by default) or when it hits a size limit.
- **Builder.** For each op it records a Merkle witness against the tree state just before that op, so refine can replay the batch without any storage access. It signs the batch with the gateway's ed25519 key.
- **Submitter.** Wraps the batch in a work package and sends it to a JAM node. This is behind an interface because the node submission API is not yet stable; see `06-risks-and-open-questions.md`.

### The `plugport-kv` service

- **refine** does all the heavy work: signature check, up to thousands of Merkle path recomputations, segment export. Refine cannot read service storage, so it never needs to: the batch carries everything.
- **accumulate** is a compare-and-swap. It reads one storage entry per shard, checks three things and writes one entry. It never touches document data.

## Shards

A shard is the unit that has its own root and sequence number. In phase 1, one shard is one PlugPort collection namespace (the shard id is `blake2b-256("plugport/shard/v1" ‖ name)`).

Why shard at all:

- Two work packages that extend the same root in the same slot conflict, and one is rejected. Separate shards never conflict, so different collections can be refined on different cores in parallel.
- A small shard's proofs are shorter.
- Shards map naturally onto PlugPort's existing per-collection ownership and privacy records.

## Write path, step by step

1. A client writes through any protocol. `DocumentStore` calls `batchWrite(puts, deletes)` on the adapter.
2. `JamAdapter` applies the ops to the pending layer, records witnesses, and appends them to the open batch for that shard.
3. At the slot boundary the batch is sealed: `seq = last_seq + 1`, `prev_root` = the anchored root, then signed and submitted.
4. Refine verifies and exports; accumulate commits. The adapter watches for the new root in service state.
5. When the on-chain root matches the batch's `new_root`, the pending writes move into the anchored layer.

Only one batch per shard is in flight at a time in phase 1. That keeps ordering trivial; the next batch waits for the previous one to accumulate. Phase 3 pipelines them using JAM work-package prerequisites.

### Consistency levels

`put` and `batchWrite` resolve according to the adapter's `ack` setting:

| `ack` | Resolves when | Latency | Use for |
|---|---|---|---|
| `local` | Applied to the replica and the write-ahead log | Milliseconds | Default; matches how users experience Redis/Mongo today |
| `anchored` | Accumulated on JAM | Several slots | Writes that must be on-chain before the client continues |

With `local`, the gateway is the single writer for its shards, so a batch can only fail for infrastructure reasons (refine error, package not guaranteed). The adapter retries the same batch with the same `seq`, which is idempotent: accumulate rejects a `seq` it has already seen.

## Read path

1. `get`/`scan` read the replica.
2. `getWithProof(key)` returns the value, the Merkle witness, and the anchored root and `seq` it was proven against. A client can verify it against service state on JAM without trusting the gateway.

## Data availability and replicas

- Each batch's ops (no witnesses) are exported as 4104-byte segments. Anyone can fetch them for about 28 days.
- A new replica syncs by taking a snapshot from any existing replica, checking the snapshot's root against the on-chain root for that shard, then replaying newer batches from DA.
- After 28 days the DA copy is gone. Long-term durability depends on replicas. Phase 4 adds a snapshot service that re-exports compacted state, so a fresh replica can always rebuild from DA alone, at a coretime cost.

## Mapping from the Monad version

| Monad today | JAM version |
|---|---|
| `PlugPortStore.sol` `mapping(bytes32 => bytes)` holds every value | Values in DA and replicas; only roots on-chain |
| `onlyGasStation` modifier | Accumulate checks the batch signer against the shard's registered key |
| `tx-sequencer.ts` nonce management | Not needed: no account nonces; ordering via per-shard `seq` |
| Gas-station MON balance monitoring | Coretime and service-balance monitoring |
| `meta:kv-registry:{seq}` plaintext key log | Not needed: batches carry plaintext keys, and the replica rebuilds from them |
| `collection-claims.ts` first-writer claims | Shards are namespaced by signing key on-chain (`"shard/" ‖ signer ‖ shard`), so a name can't be claimed by anyone else |
| AES-GCM private collections | Unchanged: ciphertext goes into batches and DA |
| `PlugPortMessageBroker.sol` pub/sub | Out of scope for phase 1; subscribers watch accumulated batches |
