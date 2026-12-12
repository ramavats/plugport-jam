# 07 · Local testnet

How to run `plugport-kv` on a local PolkaJAM network.

## Versions

| Piece | Version | Why |
|---|---|---|
| PolkaJAM | v0.2.0 (2 Dec 2026, protocol 0.8.1) | Binary-only releases from `paritytech/polkajam-releases` |
| `jam-pvm-common`, `jam-types` | 0.2.0 | The SDK line that matches PolkaJAM v0.2.0 |
| `cargo-jam-build` | 0.2.0 | Replaces `jam-pvm-build`, which no longer installs |
| Rust | 1.89.0 with `rust-src` | Pinned in `rust/rust-toolchain.toml` |

PolkaJAM lives in `.tools/` (gitignored). To fetch it:

```bash
mkdir -p .tools/polkajam-v0.2.0 && cd .tools/polkajam-v0.2.0
gh release download v0.2.0 -R paritytech/polkajam-releases -p 'polkajam-v0.2.0-linux-x86_64.tgz'
tar xzf polkajam-v0.2.0-linux-x86_64.tgz
```

## Build the blob

```bash
cargo install cargo-jam-build --version 0.2.0 --locked   # once
cd rust && cargo jam-build -p plugport-service
# → target/pvm/riscv64emac-unknown-none-polkavm/production/plugport-service.jam (~72 KB)
```

## Run end to end

```bash
scripts/local-testnet.sh                               # start testnet, build, deploy → .local/service.json
cd ts/packages/jam-adapter && npx tsx scripts/e2e-local.ts
scripts/local-testnet.sh stop
```

The testnet runs six validators and one RPC node (`ws://localhost:19800`), keeping chain data in `/tmp/testnet-*`: about 22 MB after 15 minutes of testing. The PolkaJAM binaries take 51 MB unpacked.

**WSL and other hosts without unprivileged `userfaultfd`:** PolkaVM's fast recompiler can't start, and the nodes exit with `failed to create an userfaultfd: permission denied`. `local-testnet.sh` detects this and sets `POLKAVM_BACKEND=interpreter`. That's slower, but gas accounting is identical. To use the recompiler instead, run `sudo sysctl -w vm.unprivileged_userfaultfd=1` once.

## Diagnostics

| Script (in `ts/packages/jam-adapter/scripts/`) | What it does |
|---|---|
| `diag-package.ts` | Submits one batch and follows its package through `workPackageStatus`, then dumps the work report |
| `report.ts <report_hash>` | Decodes our refine result from a work report: `Ok` plus accepted/rejected, or `Panic`, `OutOfGas` and so on |
| `measure-gas.ts` | Refine gas for batches of different shapes |

## First run results (12 Dec 2026, PolkaJAM v0.2.0, interpreter backend)

- **End to end works.** Two batches, 20 puts and then a 12 KB put plus a delete, were committed and finalized in 17–22 s each. Proofs from the adapter verify against the root read from chain state.
- **First bug found on the real network:** refine panicked on the first signature check. ed25519 arithmetic overflows the default PVM stack. Fixed with `polkavm_derive::min_stack_size!(512 KiB)` in the service. Host tests can't catch this, so `diag-package.ts` and `report.ts` exist for exactly this kind of failure.
- **Refine gas** (budget 1,000,000,000 per item):

  | Batch | Payload | Gas |
  |---|---|---|
  | 1 small put | 324 B | 3.1M, mostly the fixed signature check |
  | 10 small puts | 2.7 KB | 4.5M |
  | 100 small puts | 38 KB | 25.6M |
  | 300 small puts | 129 KB | 82.2M |
  | 1 × 100 KB value | 100 KB | 22.9M |

  About 268k gas per small put (per-op cost grows slowly with tree depth) and about 200 gas per value byte. **A full 180 KiB batch uses under 10% of the refine budget, so package size was the binding limit, not gas.** That led to moving batch data into extrinsics.

## Extrinsics (second run, same day)

Batches over 64 KiB now travel in work-item extrinsics of at most 1 MiB each, behind a 12-byte envelope payload (`docs/03-data-formats.md`).

- **End to end:** a single atomic 2 MB write (5 × 400 KB documents) went as a 349-byte package plus 2 extrinsics, exported 488 DA segments, and committed in 26 s. Proofs verify against chain state.
- **More gas numbers:**

  | Batch | Payload | Gas |
  |---|---|---|
  | 1000 small puts | 484 KB | 306M |
  | 1 × 1 MB value | 1 MB | 201M |
  | 1 × 2 MB value | 2 MB | Rejected in refine: over the 1 MiB value limit (code 6) |

- **Rejections are now visible.** On rejection, refine pads its exports to the declared count, so the work report carries our rejection code instead of a bare `BadExports`.
- **Adapter defaults that follow from these numbers:** at most 1024 ops, 4 MiB payload, and about 800M *estimated* refine gas per batch, whichever comes first. The estimate assumes 650k gas per op (2.5× the measured cost, to cover deeper trees), 220 per byte and 5M fixed.

## How a batch reaches the chain

`JamRpcSubmitter` talks to the node over the JIP-2 RPC (`ws://localhost:19800`):

1. `finalizedBlock`, `parent`, `stateRoot`, `beefyRoot` fill the refine context. `serviceData` gives the service's code hash (bytes 1–32).
2. It encodes a one-item work package that declares the batch's export count. `ts/.../src/package.ts` matches `jam-types`' own encoder byte-for-byte (`test-vectors/work-package-v1.json`).
3. `submitWorkPackage` returns once a guarantor accepts the package. It says nothing about refine or accumulate.
4. The submitter polls `serviceValue(head, service, "shard/" ‖ signer ‖ shard)` until the entry shows this batch's seq and record hash (committed), the same seq with a different record (rejected), or the timeout passes (retry).

Why not `jamt item`: it always declares zero exports, and our refine exports the batch to DA. JAM treats a mismatch as an error, so the item would never accumulate.

## Confirmed on v0.2.0

- **Authorizer:** the null authorizer, code hash `f8d86b97…2e86`, auth code host 0. Captured from a `jamt item` package through a logging proxy.
- **JIP-2 methods** used here all work as specified: `parameters`, `bestBlock`, `finalizedBlock`, `parent`, `stateRoot`, `beefyRoot`, `serviceData`, `serviceValue`, `submitWorkPackage`, `workPackageStatus`, `workReport`.
- **`jamt create-service --raw`** prints the new service id in hex. v0.2.0's `jamt item` also gained `--exports`, but it can't sign or build our batches, so the adapter uses its own packages.

## Accumulate gas (2026-12-12)

Measured with a build that logs `gas()` from accumulate (`--features gas-log`, deployed separately as service 5; never use it for real traffic). Run with `SERVICE_ID=<id> npx tsx scripts/measure-acc-gas.ts`, then `grep plugport-gas .local/testnet.log`.

| Case | `apply` | Accumulate body | Total per item |
|---|---|---|---|
| Claim a new shard | 11,935 | 36,568 | ~41,800 |
| Update, small batch | 17,834 | 42,467 | ~47,700 |
| Update, 1,000-op batch | 17,834 | 42,467 | ~47,700 |
| Batch rejected in refine | 267 | 22,382 | ~27,600 |
| Stale seq, refused in accumulate | 14,583 | 39,060 | ~44,300 |
| Two shards in one block | ~11,900 each | 66,511 for both | ~36,000 each |

"Total" is the requested limit minus gas left at exit; about 5,200 goes to program start-up before our code runs, and `checkpoint` costs 151. Accumulate cost doesn't depend on batch size: refine's output is a fixed-size summary.

**Default changed from the protocol maximum (10,000,000) to 200,000 per item**, about 4× the worst case measured. This matters for packing: a package's work items share the 10M accumulate limit, so at the maximum only one item fits per package; at 200k up to 16 can (the item limit). Retested on the real gateway and on service 5: every case commits, with about 150k gas left over. The service's minimum item gas is 10,000 as deployed by `jamt`.

## The PlugPort gateway on JAM

`gateway/` is a copy of the production gateway (an exact export of prod commit `0614e82`, in its own git repo, ignored by this one). The production repo is never modified. The copy gains:

- `packages/server/src/storage/jam-backend.ts`: `LazyJamAdapter` (the KVAdapter; `createStorageAdapter` is synchronous, so the adapter opens in the background and calls wait for it), `jamConfigFromEnv`, and dev routes `GET /api/v1/jam/status`, `/keys` and `/proof`.
- `createStorageAdapter` in `index.ts` picks it when `JAM_RPC_URL` is set. Monad and in-memory behave as before.
- `@plugport/jam-adapter` linked from `ts/packages/jam-adapter` (build it first: `npm run build` there).

Run against a local testnet (service id from `.local/service.json`):

```sh
cd gateway && npx pnpm@9.15.0 install --filter "@plugport/server..."
cd packages/server
HOST=127.0.0.1 HTTP_PORT=18080 WIRE_PORT=27117 \
JAM_RPC_URL=ws://localhost:19800 JAM_SERVICE_ID=<id> JAM_SIGNING_SEED=<64 hex> \
JAM_DATA_DIR=../../../.local/jam-data JAM_PROOF_API=true npx tsx src/index.ts
# in ts/packages/jam-adapter:
npx tsx scripts/gateway-e2e.ts
```

| Env var | Meaning |
|---|---|
| `JAM_RPC_URL` | Node RPC; turns the JAM backend on |
| `JAM_SERVICE_ID` | plugport-kv service id |
| `JAM_SIGNING_SEED` | Batch-signing ed25519 seed. Required when `NODE_ENV=production`. Otherwise, with `JAM_DATA_DIR`, a development key kept in `<dir>/dev-signing-seed` (mode 600); without it, a throwaway key |
| `JAM_DATA_DIR` | Where the shard's replica store lives (`<dir>/shard-<id>/`: snapshot plus write-ahead log). With it, writes are on disk before they are acked and a restart reopens the shard. Without it the replica is memory-only |
| `JAM_SHARD` | Shard name. Default: the one kept in `<dir>/shard-name`, or a new shard per start when memory-only |
| `JAM_COLLECTIONS` | Only these collections go to JAM (`orders,audit_*`: names, or prefixes ending in `*`); the rest stay on the Monad or in-memory backend. Unset: everything goes to JAM |
| `JAM_MIGRATE=true` | With `JAM_COLLECTIONS`: data of a JAM collection still on the other backend is moved to JAM at startup (copied, then deleted there). Without it, startup refuses rather than hide that data |
| `JAM_AUTHORIZER`, `JAM_ACK` | Authorizer code hash (default: the null authorizer); `local` or `anchored` |
| `JAM_PROOF_API=true` | Enables `/keys` and `/proof`. They read raw storage keys with no collection ACLs, so they're refused when `NODE_ENV=production` |

**Result, 2026-12-12, service 4.** The real MongoDB Node driver (`mongodb@6`) ran createIndex, insertOne, insertMany(50), updateOne, deleteOne, find and findOne. The gateway's write path became two batches: a 64 KB inline package and a 75 KB one through an extrinsic. Both committed about 21 s after the last write. The gateway's root matched the shard root read from JAM state. An updated document, an untouched one and a deleted one (non-membership) all verified by proof against that root. `mongosh` isn't installed here; the driver speaks the same wire protocol.

Batch payloads from the gateway are mostly proofs (about 0.5 KB per op), so a 52-document write is 64 KB of payload but only 3 exported segments.

### Gateway bugs found, and fixed (2026-12-12)

Both are fixed in `gateway/`:

1. **insertMany of more than 21 documents failed** with "Document nesting exceeds maximum depth of 20". `wire-server.ts` had `documents.map(normalizeDocument)`, and `map` passed each document's index as `depth`. Now `map((doc) => normalizeDocument(doc))`.
2. **`countDocuments()` returned 0.** Drivers send it as an aggregate with `$group`, which the aggregate handlers (wire and HTTP) skipped. New `aggregation-group.ts` implements `$group`: `_id` as a constant, `"$path"` or an object of those, with `$sum`, `$avg`, `$min`, `$max`, `$first`, `$last`, `$push`, `$addToSet` and `$count`. Expressions and other operators get an error reply rather than a wrong answer (on the wire, an `ok: 0` reply, not a dropped connection).

Verification: the full server suite passed (50 files, 549 tests), eslint is clean, and the real MongoDB driver against the patched gateway passed insertMany(200), `countDocuments` (plain, filtered, limited, empty), `$group`, and an error for an unsupported operator.

### PlugPort's test suites on JAM (2026-12-12)

| Suite | In-memory backend | JAM backend |
|---|---|---|
| HTTP integration, compatibility and aggregate (`gateway/tests/integration`, live gateway, service 6) | 62/62 | 62/62 |
| Server unit suites, every `InMemoryKVStore` swapped for the JAM adapter over `SimulatedJam` (`vitest -c vitest.jam.config.ts`) | 554/554 | 554/554 |
| k6 load test (`tests/load/crud-mix.js`, up to 2000 users) | thresholds fail | thresholds fail (see below) |

The swap (`gateway/packages/server/test-support/jam-kv-setup.ts`) sends every write of every unit test, including the PostgreSQL, MySQL and Redis protocol tests, through batching, signing, Merkle proofs and the service's refine and accumulate checks.

It found one real gap: **bulk writes of more than ~1000 keys failed** with "exceeds the 1024-op batch limit". DocumentStore writes up to 5000 documents (plus their index entries) in one `batchWrite`. The adapter now spreads a write that doesn't fit one batch over consecutive batches. A write that fits stays in one batch and atomic on-chain; a larger one is atomic on the replica and its batches land in order, so an observer can see an intermediate root between them. The WAL logs such a write per batch, so crash replay stays exact (tested).

Live: `insertMany` of 3000 documents plus 3000 single inserts through the MongoDB driver became 15 batches of up to ~670 KB (24 exports each). All 6000 committed (seq 7 to 21) about 5 minutes after the last write, one batch in flight at a time (pipelining is phase 3). Root matches the chain; sampled documents verify.

**k6 load test** (k6 v1.4.2 in `.tools/k6`). As written it can't pass against today's gateway from one machine: the HTTP API limits each IP to 100 requests and 20 writes per 10 s, so 99.8% of requests got 429 on either backend. The gateway copy now has `RATE_LIMIT_DISABLED=true` (refused when `NODE_ENV=production`) for load tests. With it:

| | In-memory | JAM (WAL on `/mnt/c`) |
|---|---|---|
| Requests/s | 765 | 287 |
| Iterations/s (one insert each) | 136 | 47 |
| Insert p50 / p95 | 0.4 s / 27 s (9% failed) | 6.4 s / 22 s (0 failed) |
| Find p95 | 1.2 s | 10 ms |
| "verify auth handled" check | fails | fails (test expectation, unrelated to storage) |

Every virtual user writes to the same collection, and DocumentStore serializes writes per collection, so both backends queue at 2000 users. On JAM each write also waits for its WAL sync (2.5 to 5 ms measured) and an insert does more than one synced write (document batch, then collection metadata), which caps one collection at about 50 inserts/s. Options, not done: a WAL mode that syncs on a timer instead of per write (faster, loses the last few ms of acked writes on a crash), or fewer KV writes per insert in DocumentStore.

**Gateway bug found, and fixed in `gateway/` (2026-12-12):** queries returned at most 1000 documents when no limit was given (`DEFAULT_QUERY_LIMIT`), and `getMore` always returned an empty batch, so drivers never saw the rest. `countDocuments()`, `count`, `distinct`, aggregation and `$lookup` all started from that capped query. The data itself was all stored. Same in the in-memory backend, so not JAM-specific.

The fix: real cursors (`wire-cursors.ts`: `find` and `aggregate` return a cursor when more remains, `getMore` and `killCursors` work, cursors are per connection, capped and expire after 10 idle minutes); `count` uses the store's count; aggregation, `distinct` and `$lookup` (wire and HTTP) read their whole input through `DocumentStore.findAll`, up to 100,000 documents and an error past that rather than a truncated answer. Rate limits became configurable: `RATE_LIMIT_MAX`, `RATE_LIMIT_WRITE_MAX`, and `RATE_LIMIT_DISABLED` (refused in production). Verified: the server suite passes (560 tests); the MongoDB driver with 6000 documents gets every count, find, distinct and aggregate right; on the JAM gateway `countDocuments()` now reports 6000.

### Per-collection routing (2026-12-12)

`storage/backend-router.ts` (`BackendRouter`) sits under the privacy `RoutingAdapter` as its public store: `doc:` and `idx:` keys of JAM collections go to JAM, everything else (other collections, all `meta:` and `analytics:` keys, so collection metadata too) to the other backend. Scans and counts that span both are merged in key order. A write that touches both is atomic on each but not across them; DocumentStore never does that, since a document and its index entries share a collection.

Live on service 6 with `JAM_COLLECTIONS="orders_*,routed"` and the in-memory backend: `routed` documents were on JAM and verified against the chain root after the restart; `plain` had no keys on JAM; `gateway-e2e.ts` (collection `orders_<ts>`) passed. `JAM_MIGRATE` is covered by unit tests (450 documents and their index entries moved, counts and queries unchanged); it hasn't run against Monad.

### Shard ownership (2026-12-12)

The service now keys each shard's entry by `"shard/" ‖ signer ‖ shard` instead of `"shard/" ‖ shard`, so another key can't claim a shard name before its owner (it gets its own, separate shard). Redeployed as **service 6**; services 3 to 5 use the old layout. `GET /api/v1/jam/status` reports the gateway's `signer`. On service 6, `gateway-e2e.ts` and a restart check pass.

### Restarts (2026-12-12)

With `JAM_DATA_DIR` set, the adapter keeps a snapshot of the committed state and a write-ahead log of everything after it (format in `03-data-formats.md`). On start it rebuilds the replica from them and checks the state at the chain's seq against the chain's root; sealed batches the chain doesn't have yet are resubmitted unchanged. `ack: local` now means the write is on disk.

`scripts/restart-e2e.ts write|check <collection> <n>` drives it through the MongoDB driver. Results on service 4:

| Case | Result |
|---|---|
| `kill -9` with 70 acked docs not yet on-chain (one batch sealed and submitted, one still open) | Resumed at seq 1: the sealed batch had landed while the gateway was down, so it was recognised, not resent. The open batch was resealed as seq 2 and committed. All 70 docs present, root matches chain, proofs verify |
| `SIGTERM` with one batch pending | Shutdown waited for seq 3 to commit, then checkpointed: 8.8 KB snapshot, 45-byte WAL |
| Restart from that snapshot | Resumed at seq 3, 183 keys; every collection intact and verified; `gateway-e2e.ts` passes on top |

The adapter refuses to open, with a reason, when it can't match local state to the chain: no local state for a shard that has some, a different signing key, the chain behind the snapshot (different chain or service), a corrupted snapshot, or another shard's directory. A snapshot copied from another replica works as a starting point, since it's checked the same way.

Not covered yet: rebuilding from DA alone (phase 4), and recovering after a batch is refused (the WAL still holds it; today the operator moves the directory aside, losing the unconfirmed writes).

The gateway's full unit suite passes (537 tests). A different file fails on each full run with a 10 s `beforeAll` timeout under parallel load on WSL, and passes when run alone.
