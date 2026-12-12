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

On Linux without IPv6, community notes say the node needs `--listen-ip 0.0.0.0 --external-ip 127.0.0.1`, which `polkajam-testnet` doesn't pass through. If the testnet won't start, check `.local/testnet.log` for that first.

## How a batch reaches the chain

`JamRpcSubmitter` talks to the node over the JIP-2 RPC (`ws://localhost:19800`):

1. `finalizedBlock`, `parent`, `stateRoot`, `beefyRoot` fill the refine context. `serviceData` gives the service's code hash (bytes 1–32).
2. It encodes a one-item work package that declares the batch's export count. `ts/.../src/package.ts` matches `jam-types`' own encoder byte-for-byte (`test-vectors/work-package-v1.json`).
3. `submitWorkPackage` returns once a guarantor accepts the package. It says nothing about refine or accumulate.
4. The submitter polls `serviceValue(head, service, "shard/" ‖ shard)` until the entry shows this batch's seq and record hash (committed), the same seq with a different record (rejected), or the timeout passes (retry).

Why not `jamt item`: it always declares zero exports, and our refine exports the batch to DA. JAM treats a mismatch as an error, so the item would never accumulate.

## Unconfirmed until the node runs

- **The authorizer.** Community tooling for v0.1.29 uses code hash `f8d86b97…2e86`, hosted by service 0. The scripts default to it and accept `JAM_AUTHORIZER` to override. Confirm it for v0.2.0.
- **JIP-2 method names and shapes on v0.2.0.** Taken from the spec and v0.1.29 tooling.
- **`jamt create-service` arguments and output** on v0.2.0.
- **Refine gas per op.** This decides the real batch limits.
