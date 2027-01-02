# Golden vectors

These files pin the bytes of every signed, stored and wire type of the format revision of ADR-010 and the transaction layout of ADR-011. cerebral-sdk and the mobile FFI copy them, pinned to a node commit, and check that their encoders produce the same bytes (ADR-010 migration step 5, ADR-011 build step 6).

The test `crates/cerebral-cli/tests/golden_vectors.rs` builds each vector from its field values, encodes it, decodes the encoding, and compares the result with these files byte for byte. It also decodes the bytes in each file directly and checks they re-encode to themselves. After an intended format change, write the files again with:

```text
CEREBRAL_WRITE_VECTORS=1 cargo test -p cerebral-cli --test golden_vectors
```

## Files

| File | Holds |
| --- | --- |
| `consensus.json` | Envelope v2 for each flat-path message (pre-prepare 16, prepare 17, commit 18, view change 19 with and without a lock, new view 20), commit certificate v2, block, committed block, block sync request and response, and the phase tag table |
| `transactions.json` | One signed transaction of every kind of ADR-011, the refusal vectors with their reason codes, and block payload v2 framing with its refusals |
| `state.json` | The salted reference of rule PD3, the state root over the five state tables, the fee of each kind under rules F1 and F2 (`fee_table`), and the period index of a mandate with the worked example of ADR-011's debit order section (`mandate_period_table`) |
| `genesis.json` | The ADR-011 ledger section under testnet defaults, and two `genesis.bin` builds of one source that differ only in `launch_nonce`, with their chain identifiers |
| `signatures.json` | Ed25519 signatures that the verification rule of ADR-010 note 17 refuses, each on an `InstantPayment` that passes every rule before G6, and one signature it accepts |
| `consensus_p256.json` | Envelope v2 for a prepare and a commit of a scheme 1 validator, commit certificate v2 and a committed block with its signature, and the prepare refused with a high `s`, with scheme byte 0 and on a network that lists scheme 0 alone |
| `signatures_p256.json` | ECDSA P-256 signatures of scheme 1 that rules CS1 to CS4 of ADR-010 and rule G6 of ADR-011 refuse, and one signature they accept, as `Signature` vectors |
| `identity.json` | The identity attestation of queue row B08: the salted commitment from its parts (`identity_commitment`), the attestation that carries it, the removal of one, and the state root with two records in table 4. Accounts outside `fields` are encoded, the scheme byte and then the key |
| `names.json` | The names of queue row X6: a registration and one of the longest name, the rows NR1 to NR4 on 32 texts with the reason or the reading form of each (`name_rules`), and the state root with two records in table 5. A wallet checks a name with `name_rules` before it signs. |

## Format

Each file is one JSON object.

| Key | Content |
| --- | --- |
| `format` | `cerebral-golden-vectors/1`. A reader refuses any other value |
| `group` | The file's group name |
| `chain_id` | Hex of the chain identifier every vector in the file signs for: the chain identifier of the first build in `genesis.json` |
| `vectors` | An array of vector objects |

Every byte string is lowercase hex with no prefix. Every integer of 64 or 128 bits is a decimal string, because a JSON number loses precision above 2^53. Every vector has a `name` and a `description`. The other keys depend on the vector.

| Key | Content |
| --- | --- |
| `type` | The decoder that reads `bytes_hex`: `SignedMessage`, `CommitCertificate`, `Block`, `CommittedBlock`, `BlockRequest`, `BlockResponse`, `SignedTx`, `BlockPayload`, or for a vector that must be refused, `RefusedTx` and `RefusedBlockPayload`. A `Signature` vector has no `bytes_hex` and holds the keys of the table below |
| `bytes_hex` | The encoded value: the signed message, the signed transaction, the certificate, and so on |
| `signing_seed` | The 32-byte Ed25519 secret key that signed the vector. Test keys only |
| `fields` | The field values the bytes encode, in the order of the layout |
| `envelope_hex`, `signed_hash_hex`, `signature_hex` | For a consensus message: the envelope bytes, their hash under `cerebral:envelope:v2` (what the key signs), and the signature |
| `tx_hex`, `tx_id`, `signature_hex`, `length` | For a transaction: the bytes before the signature, their hash under `cerebral:tx:v2` (the transaction id, what the key signs), the signature, and the signed length |
| `reason` | For a refused transaction: the reason code of ADR-011 |
| `public_key_hex` | For a signature vector: the 32 key bytes of `signer`, after its scheme byte. A vector with no `signing_seed` was signed without a private key, by curve arithmetic |

A vector of `consensus_p256.json` also holds `enabled_schemes`, the `signature_scheme` byte of each signature, and `signing_scalar` for the P-256 test key. It writes a validator id encoded, the scheme byte and then the key, where `consensus.json` writes the bare 32 bytes. A `RefusedMessage` vector holds a signed message that a node refuses, with `reason` `bad_encoding` for a decode refusal and `signature_invalid` for a refused signature.

A `Signature` vector holds these keys.

| Key | Content |
| --- | --- |
| `enabled_schemes` | The scheme list of the genesis file the verdict applies under, `[0]` or `[0, 1]` |
| `tag`, `message_hex` | The domain tag and the bytes signed |
| `digest_hex` | D, the hash of `message_hex` under `tag`, which scheme 0 signs |
| `prehash_hex` | `SHA-256(D)`, the hash the P-256 curve operation takes (rule CS3) |
| `encoded_key_hex` | The signer key with its scheme byte, as an `account` field writes it: 34 bytes for scheme 1 |
| `key_refused` | Whether rule CS1 refuses the key bytes on their own, before any signature is checked. An implementation must refuse each key marked `true` at decode, and accept each key marked `false` |
| `encoded_signature_hex` | The signature with its scheme byte, as a transaction writes it: 65 bytes |
| `signing_scalar` | For a vector signed with the P-256 test key, its 32-byte big-endian secret scalar. The nonce is the RFC 6979 nonce for SHA-256, and a high `s` is replaced by `n - s`. Test keys only |
| `verdict`, `reason` | `accepted`, or `refused` with the reason a node gives a transaction from that key and signature under ADR-011: `bad_tx_encoding` for a decode refusal under rule G4, `signature_invalid` for a scheme mismatch, a key outside rule CS1 or a failed verification under rule G6 |

An implementation checks a `Signature` vector by decoding the key and the signature against `enabled_schemes`, decoding the key under rule CS1, comparing the signature's scheme byte with the key's, and verifying ECDSA-SHA256 over D with `s` at most `(n - 1) / 2`. A verifier that skips the low-S check accepts `sig_p256_high_s_refused`. One that hashes the message bytes in place of D refuses `sig_p256_valid`, and one that takes D as the hash accepts `sig_p256_prehash_of_d_refused`. A phone signer must therefore use `SHA256withECDSA` on Android and `.ecdsaSignatureMessageX962SHA256` on iOS with D as the message. A phone keystore draws a random nonce, so its signatures differ in bytes from these and are checked by verification, never by comparing bytes.

A refused transaction is checked with rules G1 to G6 against `chain_id` and the kinds this build enables (`0x01`).

The vectors of `signatures.json` hold one verification rule to every implementation: strict RFC 8032 verification with canonical encodings of the key and `R`, `s` below the group order, no key or `R` of small order, and the cofactorless equation `[s]B = R + [k]A` compared on the encoding of `R`. A cofactored verifier, a verifier that reduces a non-canonical y, and the plain equation without the small-order checks each accept at least one of the refused vectors. `sig_accepted_mixed_order_key` must verify, which keeps an implementation from refusing more than the node. The vectors whose reason must not depend on the enabled kinds (`kind_not_enabled` of a reserved tag, the trailing byte, the truncation and the kind swap) are checked against a network that enables the ten kinds `0x01` to `0x22`.

## Layout rules

The codec of `crates/cerebral-consensus-core/src/codec.rs` writes integers as fixed-width little-endian, a byte string or list as a `u64` length then its items, an `Option` as one tag byte (0 none, 1 some) then the value, and a fixed array as raw bytes. An enumeration is its declared `u8`. A public key or a signature is a scheme byte (0 Ed25519, 1 P-256, refused unless the genesis file enables it) then the key (32 bytes for scheme 0, 33 for scheme 1) or the 64 signature bytes. A transaction list in a block payload is a `u64` count then the transactions back to back, each with the fixed length of its kind.

## Not yet pinned

`fee_table` of the ADR-011 vector table landed with ADR-011 build step 2 (queue row A01), and `mandate_period_table` with build step 3 (queue row A02). `block_payload_v2_all_kinds` needs the ledger rules of ADR-011 build step 4, and lands with that step.
