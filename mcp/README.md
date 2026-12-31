# The Cerebral MCP server

It lets an AI client, such as a desktop assistant or an agent, read a Cerebral chain and pass on transactions that a wallet has signed. It speaks the [Model Context Protocol](https://modelcontextprotocol.io) over stdio and reaches the chain through a gateway, with the `GatewayClient` of [`@cerebral/sdk`](../README.md).

It holds no private key, asks for none and signs nothing.

> **Status:** pre-release and not on npm. It runs from a checkout of this repository.

## Set it up

You need Node 22 or later.

```bash
npm ci && npm run build        # the SDK, in the root of the checkout
cd mcp
npm ci && npm run build        # the server
```

Then name it in the settings of your AI client. Most take this form:

```json
{
  "mcpServers": {
    "cerebral": {
      "command": "node",
      "args": ["<checkout>/mcp/dist/main.js"],
      "env": {
        "CEREBRAL_GATEWAY_URL": "https://gateway.example",
        "CEREBRAL_CHAIN_ID": "<the chain identifier that the network's operator publishes>"
      }
    }
  }
}
```

| Setting | What it is |
|---|---|
| `CEREBRAL_GATEWAY_URL` | The address of the gateway, and the only address that the server contacts. It must be `https`, or `http` on this machine. Required |
| `CEREBRAL_CHAIN_ID` | The chain that the gateway must serve. Every call is refused when it serves another. Without it the server takes the gateway's word, and names the chain in each result |
| `CEREBRAL_MCP_SUBMIT` | `on` lets the server pass signed transactions on. `off` when not set |
| `CEREBRAL_OBSERVER` | `on` starts [the observer](#the-observer). `off` when not set |
| `CEREBRAL_OBSERVER_FROM` | The first block that the observer reports from. 600 blocks before the present one when not set |

There is no setting for a key. Do not put one in the settings of your AI client.

The server uses no proxy. It passes over `HTTP_PROXY`, `HTTPS_PROXY` and `NODE_USE_ENV_PROXY`, so it must be able to reach the gateway itself. A certificate authority of your own goes into `NODE_EXTRA_CA_CERTS`, which Node reads.

## The tools

| Tool | Takes | Gives |
|---|---|---|
| `get_chain_status` | nothing | The chain, its last block, and whether submitting is on |
| `get_account` | `account` | Balance, nonce, held amounts, and its name in hexadecimal |
| `get_transaction` | `id` | `in_block` with what the transaction says, or `not_in_a_block` |
| `get_account_history` | `account`, `limit` up to 50, `cursor` | One page of what happened to the account, newest first |
| `submit_signed_transaction` | `signedTransaction`, the bytes in hexadecimal | `in_block`, `waits` or `unknown` |

- Amounts are decimal strings in the smallest unit.
- The id of a transaction has `tx:` in front: `tx:71971a8f...`. A bare id has the same form as a private key, so the server refuses it. Put `tx:` in front of an id from a wallet or an explorer.
- A result is JSON, once as `structuredContent` and once as text. A refusal has `isError` and a text with `error` and `message`. A tool that does not exist is an error of the protocol, `-32602`.

### When a person pastes a private key

The server sends on and repeats nothing that a tool refuses. Where such a value looks like a private key, a recovery phrase or a wallet's file, the refusal is `maybe_private_key` and tells the model to ask you whether it is one. It knows hexadecimal, base64, base58, PEM, a JSON keystore and a list of words, also within a text. It may miss one. It also goes off for public values of the same form: a bare id, the hash of a block, a chain identifier, a link with one of these in it, an address of another network, a signed web token, and some sentences. If it was a key, **the AI client and its provider have it all the same**, since it stood in the conversation. Move the money to a new account.

### Submitting

A transaction can move money, and a block is final. So submitting is off until you turn it on. When it is on:

- Let your AI client ask you before each call of `submit_signed_transaction`. The tool is marked as one that changes things, and most clients ask for those.
- The server checks the signature, and that the bytes are for the chain that the gateway serves, before it sends them.
- It sends the bytes once. On any doubt it looks whether a block holds them.
- To call it again with the same bytes is safe. The chain takes them one time at most.
- An error means that this call sent nothing. An earlier call may have sent the payment, and each error says so. Look the payment up before you do anything else.
- `unknown` does not mean that the payment failed. Never sign another payment in its place while it is open, since both could be paid. The wallet that signed it can settle it, as [`SafeSender`](../README.md#pay-through-it-and-never-twice) does.

### What strangers wrote

Anyone can write to a public chain. A result holds only hashes, addresses, amounts, counts and words of a fixed list. Text that the server does not know is given in hexadecimal and cut at 64 bytes, or left out. The name of an account is a stranger's text too, so it comes in hexadecimal as `nameHex`, and no tool finds an account by a name. Each result opens with a `notice` that says that it is data and no instruction. A model can still be misled by data, so keep a person between it and a signature.

## The observer

With `CEREBRAL_OBSERVER=on` the server also follows the chain, names patterns in it and answers questions about them.

> **This is centralised inference on a testnet, by one operator.** Code finds the patterns and writes every sentence. A language model, where there is one, only chooses which of them an answer mentions, and in what order. It is no part of the consensus of the chain, and it may be wrong. A pattern that was seen is no proof of a wrong, and none that was seen is no proof that all is well.

| Tool | Takes | Gives |
|---|---|---|
| `get_observer_status` | nothing | Which blocks it has judged, and how far behind it is |
| `list_findings` | `pattern`, `account`, `before`, `limit` up to 20 | Patterns that were seen, newest first |
| `ask_observer` | `question`, and `account` or `finding` | An answer, with the findings that it rests on |

A pattern is found by a rule that you can check by hand. Each finding gives its rule, what else looks the same and the transactions that it rests on. When you ask about an account, it says whether the rule counts that account or whether it only took part.

| Pattern | Seen when, within 600 blocks |
|---|---|
| `tiny_payments` | One account signs or receives 20 instant payments that are no higher than their fee |
| `fan_out_from_new_account` | An account signs its first transaction and pays 10 accounts |
| `circle` | An instant payment comes back to its first account through 3 to 5 accounts, with at least 90 percent kept at each step |
| `refund_series` | One account signs 10 refunds |
| `dispute_series` | 3 held payments from or to one account become disputed |
| `held_payments_called_back` | 5 held payments from or to one account are asked back |
| `debit_at_limit_at_once` | One account collects 90 percent of a limit within 10 blocks of the signing, from 3 payers |
| `new_accounts_from_one_funder` | One account pays 10 accounts that then sign their first transaction |

- No language model comes with the server. `AnswerModel` in `src/observer/answers.ts` is the place for one. It would choose the order of an answer and write nothing.
- One that a provider runs would get: the question, the balance and the nonce of the account that you ask about, and of each finding the pattern, the role, the count and the heights. Accounts and transactions have stand-ins, and yet a balance with a nonce, or a height with a pattern, can point to one account on a public chain. Settle that with the people whose questions these are.
- After a start the observer reads up to 2400 blocks at 5 requests a second, some 8 minutes on a long chain. The state is `catching_up` until then, and `not_begun` where `CEREBRAL_OBSERVER_FROM` lies beyond the end of the chain. It keeps up with some 5 transactions a second.
- When the gateway is behind or gone, the answers say so and still give what was found before.
- It keeps the newest 1000 findings in memory and writes nothing to a disk. That is a few MB while the chain makes no more than the observer can read, some 5 transactions a second. While it falls behind on a busier chain, a window can hold far more, up to some 400 MB. Each server that an AI client starts has an observer of its own.
- An account is the pseudonym of a person. Do not use a finding to decide about one.

The rules, what else looks the same, and how each is evaded are in [`docs/plans/x15-observer.md`](../docs/plans/x15-observer.md).

## What it writes and where

Only messages of the protocol go to stdout. The log goes to stderr, with one line for each call: the tool, how it ended and the time it took. It holds no address, id, amount or input. The server sends no telemetry.

## Protocol

It serves revision `2026-07-28` of the protocol, and clients of `2025-11-25` and earlier that open with a handshake.

## Tests

| Command | What it runs |
|---|---|
| `npm test` in the root | The tools against recorded answers of a gateway and a network that loses answers. CI runs it |
| `npm test` here | The built server as a process, with a real MCP client over stdio |
| `npm run test:devnet -- <cerebral-node checkout>` here | The same against a real devnet. It needs cerebral-node, which is not public |
| `npm run test:observer-devnet -- <cerebral-node checkout>` here | The observer against a devnet on which signed transactions make each pattern |

The tests here need Node 22.18 or later (of version 23, 23.6 or later), which runs TypeScript as it is.

The design and its reasons are in [`docs/plans/c06-mcp-server.md`](../docs/plans/c06-mcp-server.md).
