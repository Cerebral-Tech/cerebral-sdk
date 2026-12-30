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

There is no setting for a key. Do not put one in the settings of your AI client.

The server uses no proxy. It passes over `HTTP_PROXY`, `HTTPS_PROXY` and `NODE_USE_ENV_PROXY`, so it must be able to reach the gateway itself. A certificate authority of your own goes into `NODE_EXTRA_CA_CERTS`, which Node reads.

## The tools

| Tool | Takes | Gives |
|---|---|---|
| `get_chain_status` | nothing | The chain, its last block, and whether submitting is on |
| `get_account` | `account` | Balance, nonce and held amounts |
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

Anyone can write to a public chain. A result holds only hashes, addresses, amounts, counts and words of a fixed list. Text that the server does not know is given in hexadecimal and cut at 64 bytes, or left out. Each result opens with a `notice` that says that it is data and no instruction. A model can still be misled by data, so keep a person between it and a signature.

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

The tests here need Node 22.18 or later (of version 23, 23.6 or later), which runs TypeScript as it is.

The design and its reasons are in [`docs/plans/c06-mcp-server.md`](../docs/plans/c06-mcp-server.md).
