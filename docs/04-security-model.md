# 04 · Security model

## What the chain guarantees

For each shard, JAM guarantees:

1. Every committed root was reached from the previous root by exactly the ops in a batch signed by the shard's registered key.
2. Every committed batch was available in DA when it was committed (JAM's availability guarantee), and stays retrievable for about 28 days.
3. Batches are applied in `seq` order, with no gaps and no forks.

## What it does not guarantee

- **That the data is true.** The gateway signs batches on behalf of users. A compromised or dishonest gateway can write anything to shards it controls. This is the same trust model as today's `onlyGasStation` in `PlugPortStore.sol`; JAM makes it auditable, not trustless.
- **That a write a client was told succeeded actually lands.** With `ack: local`, the gateway can acknowledge and then never submit. Clients that need certainty use `ack: anchored` or check `getWithProof` against the chain.
- **Long-term availability.** After DA expiry, data survives only on replicas. The root still lets anyone detect a replica serving wrong data, but not recover lost data.
- **Confidentiality.** Batches and DA segments are visible to validators and anyone fetching them. Keys are plaintext in batches.

## Threats

| Threat | Mitigation |
|---|---|
| Forged batch from a third party | Ed25519 signature checked in refine; signer checked against shard state in accumulate |
| Replay of an old batch | `seq` must be exactly `stored + 1`, and `prev_root` must match |
| Replay against another deployment of the service | `service_id` is in the signed body and checked in refine |
| Malicious witnesses producing a wrong root | Refine recomputes every transition from the proofs; the shortcut-leaf neighbor proof is checked by hash; claimed `new_root` must equal the computed one |
| Squatting a shard name before the real owner | Solved (phase 2): the service keys each shard's entry by `signer ‖ shard`. Another key writing the same name creates its own, separate shard; readers look shards up by owner key and name |
| Gateway signing key leak | Phase 4 rotation op. Until then: keep the key in an HSM or KMS, and use one key per environment |
| Leaking private collection keys | Private collections need key names hashed or encrypted before they reach the adapter. PlugPort already does this for its registry (`metadata-cipher.ts`); the JAM adapter must get the same treatment before private collections are routed to it |
| Refine resource exhaustion | Hard limits on op count, key and value size, and record size, checked before any hashing |
| Service balance drained by state growth | State is 104 bytes per shard and grows only with shard count. Shard creation is the only growth path; phase 2 adds a deposit or allowlist |

## Keys and secrets

- The gateway's batch-signing key is separate from any Monad wallet key.
- Nothing in this repo reads the prod `.env*` files. Test keys are generated from fixed seeds and are only valid for tests.
