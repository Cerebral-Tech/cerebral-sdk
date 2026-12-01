# Golden vectors

`node/` holds an unmodified copy of the golden vectors of cerebral-node, from `crates/cerebral-consensus-core/tests/vectors/` at the commit recorded in `SOURCE`. `node/README.md` is the node's own description of the files and their format.

`src/codec.test.ts` reads these files and checks that the SDK produces and accepts the node's bytes:

| Vector | Check |
| --- | --- |
| Every `SignedTx` in `transactions.json` | Encoding from the fields matches `tx_hex`, `tx_id` and `bytes_hex`; decoding returns the fields; Ed25519 over the `cerebral:tx:v2` digest with `signing_seed` reproduces `signature_hex` |
| Every `RefusedTx` | The decoder refuses it with the node's reason code under the node's rules; for `signature_invalid` the bytes decode and `verifySignedTx` returns false |
| Every vector in `signatures.json` | The bytes decode under the node's rules, and `verifySignedTx` gives the node's answer: false for each `RefusedTx`, true for `sig_accepted_mixed_order_key` |
| `block_payload_v2_mixed_kinds` | The transaction list splits at the listed offsets by the fixed length of each kind |
| `reference_salted_hash` in `state.json` | `saltedReference` matches |
| `genesis_launch_nonce` in `genesis.json` | The chain identifier of every file is the `cerebral:genesis:v1` hash of its genesis bytes |

The consensus, block payload, state root and genesis encodings stay unchecked beyond those rows: the SDK has no encoder for them.

## Refresh

Never edit `node/` by hand. A test compares every file with `SHA256SUMS` and fails on any change. After a format change lands in cerebral-node:

```bash
scripts/refresh-vectors.sh ~/repos/cerebral/cerebral-node <commit>
npm test
```

The script copies the files from the git objects of that commit and rewrites `SHA256SUMS` and `SOURCE`. `scripts/refresh-vectors.sh --check <checkout>` confirms the vendored copy still equals the pinned commit.
