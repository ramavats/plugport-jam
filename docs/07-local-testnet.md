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
4. The submitter polls `serviceValue(head, service, "shard/" ‖ shard)` until the entry shows this batch's seq and record hash (committed), the same seq with a different record (rejected), or the timeout passes (retry).

Why not `jamt item`: it always declares zero exports, and our refine exports the batch to DA. JAM treats a mismatch as an error, so the item would never accumulate.

## Confirmed on v0.2.0

- **Authorizer:** the null authorizer, code hash `f8d86b97…2e86`, auth code host 0. Captured from a `jamt item` package through a logging proxy.
- **JIP-2 methods** used here all work as specified: `parameters`, `bestBlock`, `finalizedBlock`, `parent`, `stateRoot`, `beefyRoot`, `serviceData`, `serviceValue`, `submitWorkPackage`, `workPackageStatus`, `workReport`.
- **`jamt create-service --raw`** prints the new service id in hex. v0.2.0's `jamt item` also gained `--exports`, but it can't sign or build our batches, so the adapter uses its own packages.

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
JAM_SHARD=gateway-$(date +%s) JAM_PROOF_API=true npx tsx src/index.ts
# in ts/packages/jam-adapter:
npx tsx scripts/gateway-e2e.ts
```

| Env var | Meaning |
|---|---|
| `JAM_RPC_URL` | Node RPC; turns the JAM backend on |
| `JAM_SERVICE_ID` | plugport-kv service id |
| `JAM_SIGNING_SEED` | Batch-signing ed25519 seed; required when `NODE_ENV=production`, otherwise a throwaway key with a warning |
| `JAM_SHARD` | Shard name. It must be new until replica sync exists: the adapter can't yet rebuild its replica from chain + DA after a restart |
| `JAM_AUTHORIZER`, `JAM_ACK` | Authorizer code hash (default: the null authorizer); `local` or `anchored` |
| `JAM_PROOF_API=true` | Enables `/keys` and `/proof`. They read raw storage keys with no collection ACLs, so they're refused when `NODE_ENV=production` |

**Result, 2026-12-12, service 4.** The real MongoDB Node driver (`mongodb@6`) ran createIndex, insertOne, insertMany(50), updateOne, deleteOne, find and findOne. The gateway's write path became two batches: a 64 KB inline package and a 75 KB one through an extrinsic. Both committed about 21 s after the last write. The gateway's root matched the shard root read from JAM state. An updated document, an untouched one and a deleted one (non-membership) all verified by proof against that root. `mongosh` isn't installed here; the driver speaks the same wire protocol.

Batch payloads from the gateway are mostly proofs (about 0.5 KB per op), so a 52-document write is 64 KB of payload but only 3 exported segments.

### Gateway bugs found (both also in production)

1. **insertMany of more than 21 documents fails** with "Document nesting exceeds maximum depth of 20". `wire-server.ts:776` has `documents.map(normalizeDocument)`, and `map` passes each document's index as `depth`. Fixed in the copy (`map((doc) => normalizeDocument(doc))`) with a regression test. Production has the same line.
2. **`countDocuments()` returns 0.** Drivers send it as an aggregate with `$group`. The aggregate handler doesn't implement `$group` and silently returns the matched documents, so the driver reads a missing count. `$count` and the `count` command work. Not changed in the copy.

The gateway's full unit suite passes (537 tests). A different file fails on each full run with a 10 s `beforeAll` timeout under parallel load on WSL, and passes when run alone.
