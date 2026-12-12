# 03 · Data formats

This is the byte-level contract between the TypeScript builder (`jam-adapter`) and the Rust service (`plugport-core`). Both must agree exactly; `test-vectors/` holds fixtures that both test suites check.

## Conventions

- Integers are little-endian, fixed width (`u8`, `u16`, `u32`, `u64`). No variable-length integer encoding.
- `bytes` means `u32` length followed by that many bytes.
- `H(x)` is BLAKE2b with a 32-byte output, no key.
- Domain strings are ASCII and are hashed as a prefix, for example `H("plugport/shard/v1" ‖ name)`.
- `ZERO` is 32 zero bytes.

## Identifiers

| Name | Definition |
|---|---|
| Shard id | `H("plugport/shard/v1" ‖ utf8(shard_name))` |
| Key hash `kh` | `H(key_bytes)` |
| Value hash `vh` | `H(value_bytes)` |

## Sparse Merkle tree

A binary tree of depth 256 over key hashes, with *shortcut leaves*: a subtree that holds exactly one leaf is represented by that leaf itself, at the highest possible position. Proofs are therefore about `log2(n)` siblings long instead of 256.

- Path bit `i` of a key hash (`i` = 0 at the root): `(kh[i / 8] >> (7 - i % 8)) & 1`. `0` goes left.
- Empty subtree: `ZERO`.
- Leaf: `H(0x00 ‖ kh ‖ vh)`.
- Internal node: `node(l, r) = ZERO` if both are `ZERO`, otherwise `H(0x01 ‖ l ‖ r)`.
- The empty tree's root is `ZERO`.

The tree is canonical: the same key-value set always has the same root regardless of write order. Canonical form is preserved because the only way to change the root is through the verified operations below, starting from `ZERO`.

### Proof

A proof walks from the root to depth `d`, where it ends at a terminal.

```
Proof {
  depth:     u16                 // d, 0..=256
  bitmap:    [u8; 32]            // bit i set: sibling at depth i is non-zero (i < d), same bit order as paths
  siblings:  [32] × popcount(bitmap), in increasing depth
  terminal:  u8 tag
             0 = Empty
             1 = Leaf { kh: [32], vh: [32] }
  neighbor:  u8 tag              // only meaningful for deletes, 0 otherwise
             0 = None
             1 = Leaf { kh: [32], vh: [32] }
             2 = Internal { left: [32], right: [32] }
}
```

`siblings[i]` is the hash of the child of the path node at depth `i` that is *not* on the path.

**Verification.** Start with `h` = the terminal's hash at depth `d` (`ZERO` or the leaf hash). For `i` from `d-1` down to `0`: `h = bit_i(kh) == 0 ? node(h, s_i) : node(s_i, h)`. The proof is valid for `root` if `h == root`. If the terminal is a leaf with a different `kh'`, `kh'` must share path bits `0..d-1` with `kh`.

### Applying an operation

Each op comes with a proof against the root *after the previous op in the batch*.

**Put `(k, v)`**, new leaf `L = H(0x00 ‖ kh ‖ vh)`:

| Terminal | New subtree at depth `d` |
|---|---|
| Empty | `L` |
| Leaf with same `kh` | `L` (update) |
| Leaf `L'` with different `kh'` | Let `p` = first bit index `≥ d` where `kh` and `kh'` differ. At depth `p`, the node joins `L` and `L'` in path order; from `p-1` up to `d`, each level pairs the running hash with `ZERO` on the side away from the path. |

Then hash up through the siblings as in verification.

**Delete `k`.** The terminal must be a leaf with the same `kh`.

- If `d == 0`, the new root is `ZERO`.
- Otherwise `s_{d-1}` must be non-zero (in a canonical tree a leaf below the root always has a non-empty neighbor). The `neighbor` field proves what it is:
  - `Internal { left, right }` with `H(0x01 ‖ left ‖ right) == s_{d-1}`: the subtree at depth `d` becomes `ZERO`; hash up normally.
  - `Leaf { kh', vh' }` with `H(0x00 ‖ kh' ‖ vh') == s_{d-1}`: the neighbor leaf moves up. The running hash becomes that leaf at depth `d-1`, and keeps moving up while the next sibling is `ZERO`. At the first non-zero sibling it stops moving and normal hashing resumes.

Deleting a key that is absent is rejected, so a batch can't claim a no-op delete. (The adapter drops deletes of missing keys before building.)

## Write batch (work item payload, or extrinsics)

A batch up to 64 KiB goes inline as the work item payload. A larger one is split into extrinsics of at most 1 MiB each, and the payload becomes a 12-byte envelope: `"PPX1" ‖ u32 extrinsic_count ‖ u32 total_len`. Refine joins the item's extrinsics in order and checks the total length. JAM has already checked each extrinsic against the hash and length the package declares. After joining, the bytes are exactly the inline format below.


```
offset  field          type
0       magic          "PPJ1"
4       version        u8 = 1
5       service_id     u32         // target service; refine rejects a mismatch (stops cross-deployment replay)
9       shard          [32]
41      seq            u64         // 1 for the first batch of a shard
49      prev_root      [32]
81      new_root       [32]        // claimed; refine recomputes and must match
113     signer         [32]        // ed25519 public key
145     op_count       u32
149     ops            op × op_count
                       op = tag u8 (0 = put, 1 = delete), key bytes, [value bytes if put]
--- end of body ---
        signature      [64]        // ed25519 over H("plugport/batch/v1" ‖ body)
        proofs         Proof × op_count
```

The *record* is `body ‖ signature`. It is what goes to DA and what downstream readers consume. Proofs are only needed for refine and are not exported.

Limits (initial, to be tuned from gas measurements in phase 1). In phase 1 the payload travels inside the work package, so the adapter also caps a batch's payload at 180 KiB; see `07-local-testnet.md`.

| Limit | Value |
|---|---|
| Key length | 1 KiB |
| Value length | 1 MiB (matches PlugPort's `MAX_DOC_SIZE`) |
| Ops per batch | 4096 |
| Record size | 8 MiB |

## Exported segments

`stream = u32(len(record)) ‖ record`, zero-padded to a multiple of 4104 bytes (`jam_types::SEGMENT_LEN`), split into 4104-byte segments and exported in order. A reader reassembles the segments, reads the length, and checks `H(record) == record_hash` from the refine output. The builder declares the segment count in the work item, so it computes the same number: `ceil((4 + len(record)) / 4104)`.

## Refine output (`WorkOutput`)

```
version   u8 = 1
status    u8              // 0 = accepted; non-zero = rejection code, and nothing follows
shard     [32]
seq       u64
prev_root [32]
new_root  [32]
signer    [32]
record_hash [32]
op_count  u32
segment_count u32
```

When refine rejects a batch, it pads its exports with empty segments up to the count the work item declared. That way JAM records the rejection output in the work report (readable with `scripts/report.ts`) rather than a bare `BadExports` error. Accumulate ignores rejected outputs, so the batch is not committed.

Rejection codes: `1` malformed, `2` wrong service id, `3` bad signature, `4` invalid proof, `5` root mismatch, `6` limit exceeded, `7` export failed.

## Replica store (gateway disk, not on-chain)

One directory per shard, written by `ts/packages/jam-adapter/src/replica-store.ts`.

- `snapshot`: `"PPS1" ‖ shard [32] ‖ seq u64 ‖ root [32] ‖ count u32 ‖ (u32-prefixed key, u32-prefixed value)* ‖ H(everything before)`. The committed state at `seq`; absent means seq 0, the empty shard.
- `wal-<seq>.log`: records since that snapshot. Each is `len u32 ‖ type u8 ‖ body ‖ H(type ‖ body)[0..8]`. Types: `0` shard id (always first), `1` the ops of one `batchWrite` (`count u32 ‖ (tag u8, key, value?)*`, as in the batch body), `2` a signed batch payload, exactly as submitted.

Writes: ops records are synced before the write is acked, and a batch's record is synced before it is submitted, so a batch is never signed twice with the same seq. Replay: ops records followed by a batch record are covered by it; ops after the last batch record are the batch that was open. A record that fails its check ends the log (a torn write from a crash) and is truncated.

Checkpoints (every 64 committed batches, at 64 MiB of WAL, and on close) write the new WAL, then rename the new snapshot into place, then delete the old WAL. A crash between steps leaves the old pair or the new pair intact.

## Service state

| Key | Value |
|---|---|
| `"shard/" ‖ signer ‖ shard` | `seq u64 ‖ root [32] ‖ signer [32] ‖ last_record_hash [32]` (104 bytes) |

Accumulate rules, applied to each accepted refine output in order:

1. No entry for `(signer, shard)`: accept only if `seq == 1` and `prev_root == ZERO`. Shards are namespaced by signer, so the same name under another key is a different shard and can't be squatted. Readers need both the owner's public key and the shard id.
2. Entry exists: accept only if `signer` matches, `seq == stored.seq + 1` and `prev_root == stored.root`.
3. On accept: store `{seq, new_root, signer, record_hash}`.
4. Anything else is ignored. A retried batch that was already accepted fails rule 2 harmlessly.

Accumulate yields the hash of the last accepted record as its result.
