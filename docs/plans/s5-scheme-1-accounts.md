# Queue row S5: scheme 1 accounts in the SDK

This is the design record of queue row S5: the SDK's side of accounts that hold an ECDSA P-256 key, which the keystores of Android and iOS sign with. What it says of cerebral-node holds at `4c15be8`, the commit in `vectors/SOURCE`, whose HTTP interface is version 5.

The row's acceptance check: "The SDK encodes, decodes and verifies every `tx_<kind>_scheme_1` vector byte for byte, and its reason for every refused vector matches the node's. `checkReceivingAddress` accepts a valid scheme 1 address and refuses an off-curve one."

## Acceptance evidence

| Part of the check | Test |
|---|---|
| Every scheme 1 vector encodes, decodes and verifies | `golden vectors: transactions of scheme 1` in `src/codec.test.ts` |
| The reason for every refused vector | `golden vectors: key scheme 1, ECDSA P-256` in `src/codec.test.ts` |
| A valid address accepted, an off-curve one refused | `receiving addresses of scheme 1` in `src/scheme1.test.ts` |

## Changes

| Layer | Change |
|---|---|
| Address | The encoded account in hex: 66 characters at scheme 0, 68 at scheme 1. A bare key is refused (`src/codec.ts`) |
| Transaction | Its length follows the schemes of its accounts. The signature's scheme byte is the signer's. Scheme 1 is verified as ECDSA P-256 over SHA-256 of the transaction id (`src/tx.ts`) |
| Decoder | `TxRules.enabledSchemes`, scheme 0 alone when unset |
| Blocks and genesis | A payload frames each transaction by its kind and account schemes. A `Network` holds the genesis file's schemes, and the file's accounts are read against them |
| Builders and client | Every account may be of either scheme |
| Devnet check | A scheme 1 account is paid, pays each scheme, and signs a held payment and a debit order |

Validator ids, envelope senders, certificate signatures and registry authorities stay scheme 0.

## Threats and controls

| Threat | Control | Test |
|---|---|---|
| A second valid form of one signature | A high `s` is refused | `cs2_the bound of s`, `cs2_refuses the high s twin`, `sig_p256_high_s_refused` |
| A signature of one scheme passes for a signer of the other | The byte must equal the signer's, judged after the chain identifier | `rule G6 at scheme 1` |
| Funds go to scheme 1 bytes that are no point | The builders, `sign` and the decoder refuse them | `receiving addresses of scheme 1`, `asks for no signature over a payment or a debit order to bytes that are no point` |
| A network without scheme 1 takes such an account | The decoder takes scheme 0 alone unless told, and block readers take the genesis list | `cs4_the block readers take the schemes` |
| An enclave returns another scheme's signature, or a high `s` | `signTransfer` verifies before it returns | `refuses a signature of the enclave` |

## Defaults

- `decodeSignedTx` and `decodeBlockPayload` read scheme 0 alone unless given the network's list.
- `deserialiseSignedTransaction` reads both schemes, since a stored record names no network.
- `sign` reads both schemes: the client holds no genesis file, and the node refuses a transaction of a scheme its network leaves out.

## Risks

| Risk | Why it stands |
|---|---|
| An app builds for a scheme 1 account on a network that leaves scheme 1 out | A builder does not know the network's list. The node refuses the transaction as `bad_tx_encoding` |
| A keystore returns DER and a high `s` half the time | The enclave converts both, as `SignPayload` says. The SDK refuses what it is not given in that form |
| The genesis reader does not check that a scheme 1 account of the file is a point, which the node does | A node refuses to load such a file, so no chain has its identifier |

## Effects on other repositories

The package is unpublished, so the new address form breaks no released app and there is no compatibility shim. An enclave returns the signer as an encoded account. cerebral-node needs no change.

## Rollback

Reverting the row returns the SDK to bare 64-character addresses, which a node of interface version 5 refuses, so the two move together. A genesis file that lists scheme 0 alone leaves scheme 1 accounts out without a change to the SDK.
