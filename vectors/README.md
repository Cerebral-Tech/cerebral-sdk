# Golden vectors

`node/` holds an unmodified copy of the golden vectors of cerebral-node, from `crates/cerebral-consensus-core/tests/vectors/` at the commit recorded in `SOURCE`. `node/README.md` is the node's own description of the files and their format.

`src/codec.test.ts` reads these files and checks that the SDK produces and accepts the node's bytes:

| Vector | Check |
| --- | --- |
| Every `SignedTx` in `transactions.json`, `names.json` and `identity.json` | Encoding from the fields, `00` put in front of each bare account key, matches `tx_hex`, `tx_id` and `bytes_hex`; decoding returns the fields and encodes back; Ed25519 over the `cerebral:tx:v2` digest with `signing_seed` reproduces `signature_hex`; under another `chain_id` the signature fails, and the decoder refuses the bytes as `wrong_chain` |
| Every `SignedTx` in `transactions_p256.json` | Encoding from the fields, which hold encoded accounts, matches `tx_hex`, `tx_id` and `bytes_hex`; decoding under schemes 0 and 1 returns the fields, encodes back and verifies; under scheme 0 alone, and with one byte more or less, it is refused; the vector's test key reproduces `signature_hex` |
| Every `RefusedTx` | The decoder refuses it with the node's reason code under the node's rules; a signature of the right scheme that does not verify decodes, and `verifySignedTx` returns false. The one of each reserved kind, refused for its kind alone, also encodes back byte for byte and is held to its `chain_id` as the signed ones are |
| `name_rules` in `names.json` | `checkName`, `buildNameRegister` and the check before signing give each name the node's reason or take it, and `readingOf` gives the node's reading (`src/names.test.ts`) |
| Every vector in `signatures.json` | The bytes decode under the node's rules, and `verifySignedTx` gives the node's answer: false for each `RefusedTx`, true for `sig_accepted_mixed_order_key` |
| Every vector in `signatures_p256.json` | A payment with the vector's key and signature is refused with the vector's reason, by the decoder or by `verifySignedTx`; the signature over `digest_hex` gets the vector's verdict; `checkReceivingAddress` refuses the keys marked `key_refused` and takes the rest; and every one is `bad_tx_encoding` where scheme 1 is left out |
| `block_payload_v2_mixed_kinds` | The payload decodes and encodes back byte for byte; its transaction list splits at the listed offsets by the fixed length of each kind |
| `block_refused_unknown_kind`, `block_refused_reserved_kind` | The payload decoder refuses each for its second transaction, which it names, with the node's reason for such a transaction |
| `block_refused_trailing_bytes`, `block_refused_count_over` | The payload decoder refuses each as `bad_block_encoding`, a reason of the SDK's own |
| `block`, `commit_certificate_v2`, `committed_block`, `block_request` and `block_response` in `consensus.json` | Each decodes and encodes back byte for byte; the block hashes to `block_hash`; the certificate verifies for it under the network of `genesis.json`, and not under another chain's |
| `envelope_v2_commit` in `consensus.json` | The envelope that the certificate's first signer signed, and its hash, match |
| `reference_salted_hash` in `state.json` | `saltedReference` matches |
| `genesis_launch_nonce` in `genesis.json` | The chain identifier of every file is the `cerebral:genesis:v1` hash of its genesis bytes |

The last test of `src/codec.test.ts` fails when no test of that file read a `tx_` or `block_` vector of the node.

`src/build.test.ts` holds the builders to the signed transactions, with the reference all zero for the six kinds that the node now refuses with any other, and `src/genesis.test.ts` the genesis reader to both files of `genesis_launch_nonce` and to the kinds in `genesis_ledger_section`. The other consensus messages, those of `consensus_p256.json` among them, the commitment and the attestation tree of `identity.json`, the table of names in `names.json`, the phase tags beyond the commit's, the state root, `fee_table` and `mandate_period_table` stay unchecked: the SDK has no code for them.

`src/node.generated.ts` holds values read from the node's source: the versions and limits of the SDK's block codec and genesis reader, the reason codes of the rules a builder checks, and those of the node's interface. The script that copies the vectors writes it from the same commit.

## Refresh

Never edit `node/` by hand. A test compares every file with `SHA256SUMS` and fails on any change. After a format change lands in cerebral-node:

```bash
scripts/refresh-vectors.sh ~/repos/cerebral/cerebral-node <commit>
npm test
```

The script copies every file of the node's vectors folder from the git objects of that commit and rewrites `SHA256SUMS`, `SOURCE` and `src/node.generated.ts`. `scripts/refresh-vectors.sh --check <checkout>` confirms that all of it still is what the commit in `SOURCE` gives.
