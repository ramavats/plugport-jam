# PlugPort on JAM

PlugPort's storage backend rebuilt as a JAM service. The gateway (Mongo, Postgres, MySQL, Redis and HTTP front ends) stays as it is. What changes is where writes go: instead of `PlugPortStore.sol` on Monad, batches of key-value writes become JAM work packages. The `plugport-kv` service verifies each batch in refine, exports it to JAM's data availability layer, and commits a state root in accumulate.

Status: early build, not deployed. The production PlugPort repo is untouched; this project only reads it for reference.

## Docs

| File | What it covers |
|---|---|
| [docs/01-architecture.md](docs/01-architecture.md) | Components, data flow, what lives where |
| [docs/03-data-formats.md](docs/03-data-formats.md) | Byte-level spec: batch, refine output, state keys, segments, proofs |
| [docs/04-security-model.md](docs/04-security-model.md) | Trust assumptions, threats, mitigations |
| [docs/05-operations-and-economics.md](docs/05-operations-and-economics.md) | Coretime, DA expiry, replicas, monitoring |
| [docs/06-risks-and-open-questions.md](docs/06-risks-and-open-questions.md) | What could sink this, and what is still undecided |
| [docs/07-local-testnet.md](docs/07-local-testnet.md) | Building the blob and running it on a local PolkaJAM network |

## Layout

```
rust/
  crates/plugport-core/      no_std logic shared by service and tests: codec, sparse Merkle tree, batch verification
  crates/plugport-service/   the JAM service (refine + accumulate) on jam-pvm-common
ts/
  packages/jam-adapter/      KVAdapter implementation for the PlugPort gateway
test-vectors/                byte-exact vectors that both Rust and TypeScript must reproduce
```

## Build and test

```bash
cd rust && cargo test --workspace        # Rust 1.89, pinned by rust/rust-toolchain.toml
cd ts/packages/jam-adapter && npm install && npm test
```

`jam-pvm-common` 0.2 uses edition 2024, hence the pinned toolchain. To regenerate the cross-language vectors after a deliberate format change: `REGEN_VECTORS=1 cargo test --test vectors`.

## Status

Phase 1's exit criterion is met. A copy of the PlugPort gateway (`gateway/`, its own git repo, ignored here) runs on the `plugport-kv` JAM service on a local PolkaJAM v0.2.0 testnet. Writes from the MongoDB driver commit on-chain within about 20 s, and documents verify by proof against chain state. Batches up to 4 MiB travel in extrinsics. Left in phase 1: tuning accumulate gas. Next is phase 2: replica sync and a write-ahead log, so the gateway can restart onto an existing shard. See [docs/07-local-testnet.md](docs/07-local-testnet.md).
