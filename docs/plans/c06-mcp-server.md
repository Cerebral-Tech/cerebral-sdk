# Queue row C06: an MCP server for the chain

This is the design record of queue row C06: `mcp/`, a server of the Model Context Protocol (MCP) through which an AI client reads a Cerebral chain and passes on transactions that were signed elsewhere. What it says of the gateway holds at the commit in `contract/SOURCE`.

The row's acceptance check: "Contract tests against the devnet pass for status, account, transaction lookup, history and submit of a signed transaction. The server holds no signing key."

Row X15 comes later and lets an observer answer questions through this server.

## Acceptance evidence

| Part of the check | Evidence |
|---|---|
| Contract tests against the devnet | `mcp/test/devnet-check.ts`, run by `npm run test:devnet` in `mcp/`. A real MCP client speaks over stdio to the built server, before a devnet that the harness of row C02 starts. The log is [`c06-live-run.txt`](./c06-live-run.txt) |
| No signing key | `mcp/src/package.test.ts` holds the server's imports to a list with nothing in it that signs, builds a transaction or makes a key. No tool and no setting takes a key |

## The protocol as it stands

Read on 2026-12-30 at modelcontextprotocol.io and in the npm registry.

| Finding | What follows here |
|---|---|
| The current revision is `2026-07-28`. It drops the `initialize` handshake: each request names its revision, and `server/discover` tells what a server speaks | The server speaks it |
| Clients of `2025-11-25` and earlier still open with the handshake | It serves them too, by the MCP SDK's default. The tests run a client of each |
| The TypeScript SDK is at version 2, in the packages `@modelcontextprotocol/server` and `/client` (2.6.0, Apache-2.0). `@modelcontextprotocol/sdk` 1.32.3 is the maintenance line and implements revisions up to `2025-11-25` alone | Version 2 is used, and not the package that the row was first planned with |
| Protocol logging is deprecated in favour of stderr | The log goes to stderr |
| `readOnlyHint` and `idempotentHint` can help a client decide whether to try a lost call again | They are set with that in mind, below |
| `structuredContent` must fit the tool's `outputSchema`, and the same JSON should stand in a text block | Both are given |
| A fault of the input is a result with `isError`, which the model reads, and no error of the protocol | All refusals are |
| The SDK's OpenTelemetry support is off unless a server turns it on | It is not turned on |

Version 2 also brings less with it. The server needs three packages beside it at run time (`core`, `zod` and `@opentelemetry/api`), where version 1 brings an HTTP framework.

## Choices

| Choice | Other options | Reason |
|---|---|---|
| A package of its own under `mcp/`, private, with its own lock file | A third entry of `@cerebral/sdk` | An app on a phone would install an MCP server. The package takes the SDK by `file:..`, since the SDK is not on npm |
| stdio alone | Streamable HTTP as well | HTTP needs access control, checks of the origin and a rate for each caller, and it would let others submit through the operator's server. Nobody needs it yet. X15 can start the process, as the tests do |
| The low-level `Server` of the MCP SDK | `McpServer` with `zod` schemas | Its refusals of a bad input or an unknown tool are made by the library. This server must be sure that none repeats what was sent, so it owns the check |
| A small check of a part of JSON Schema (`schema.ts`) | `zod`, or `ajv` | One object is what a client is shown and what input and output are held to. The tools then need nothing but the SDK, so the root's `npm test` runs them. The real client holds the results to the same schemas with a validator of its own |
| Five tools | One for each route of the gateway | They are what the row names. Each tool costs the model attention |
| `GatewayClient` | A second client | It checks answers against the contract and a transaction against its id |
| Settings in the environment | Arguments | AI clients set both. The list of processes shows arguments to every user of the machine |
| The chain is read at each call | Once at the start | A test network may be started afresh behind one address. Each result names the chain it is of. It costs one request more |
| Submitting is off unless `CEREBRAL_MCP_SUBMIT=on` | On, or no such tool | To read is what most want. The tool stays in the list and says that it is off, so a model can tell the person how to turn it on and does not look for another way |

## A private key in the wrong field

| Value | What happens |
|---|---|
| 32 or 64 bytes of hexadecimal, a PEM block, twelve words or more | Refused as `maybe_private_key`, with what to tell the person |
| Anything else that a field does not take | Refused as `bad_input`, by the name of the field |
| Bytes that have the length of a transaction | Decoded and their signature checked on this machine. What fails is refused as `bad_transaction` |

None of them is sent to the gateway, repeated in the answer or written to the log. The words for it are fixed, or hold the name of a known field.

The id of a transaction and a private key are both 32 bytes, and no check tells one from the other. So an id has `tx:` in front in every input and every result. A bare one is refused, and the refusal says when `tx:` may be put there. The model that calls the tool can still put it before a key.

An address begins with `00` or `01` and is longer than a key, so it needs no such mark. A key with `00` in front would pass for an address.

## Submitting

The server follows `x-send-safely` as far as a party without the key can.

| Step of the contract | The server |
|---|---|
| 1. Keep the bytes, the id and the chain | The party that signed does. The server has no store |
| 2. Send | Once for each call. Before it, the bytes are held to the chain that the gateway names now |
| 3. In doubt, read the chain and look the id up | It looks after every answer but `accepted` and `already_pending`. The chain was read just before, and a transaction that is found must hash to its id, which covers the chain |
| 4. Send the same bytes again while it is not found | The client may, by calling again. The server does not do so by itself |
| 5. Prove that a nonce was used by another | It does not. `nonce_too_low` with nothing found is `unknown` |
| 6. Time ends no doubt | No answer says that it does |
| 7. Replace at the same nonce | That needs the key, so the text sends the person to the wallet |

| State | When |
|---|---|
| `in_block` | The lookup found it. A second call after a commit gives this and not `nonce_too_low` |
| `waits` | The node took the bytes, or had them |
| `unknown` | All else, a refusal by the node included |

- A refusal is `unknown` even where its reason can never pass, such as `zero_amount`. The SDK's table of final reasons is internal to it. The answer that this server gives is safe in both cases, and it costs a person a look at the wallet in the rare one.
- `unknown` is a result and not an error, since a model reads an error as a failure.
- Each state says what is known, what is not known and what to do next, in words of the server.
- An error of this tool means that the call sent nothing. It says so, and that an earlier call may have.
- `idempotentHint` is true: the chain takes one transaction for each nonce, so the same bytes have one effect. `destructiveHint` is true, so that a client asks a person.
- Once the bytes leave, the end of the call does not end the request. It would not call them back.
- A call takes up to 45 s, below the 60 s after which the client of the MCP SDK gives up. One that waited long for its turn may take more. The description says that no answer at all is a doubt too.

## What strangers write

| Text | What becomes of it |
|---|---|
| A kind, an event or a reason that this server does not know | `unknown` or `unrecognised`, with up to 64 bytes of it in hexadecimal |
| The gateway's `detail` of a refusal | Left out. The reason says the same |
| Fields of a transaction or an event of an unknown kind | Left out |
| `reference` and `commitment`, 32 bytes that a signer chose | In hexadecimal, as the chain gives them |
| Every other value | Held to its form: a hash, an address, an amount, a count or a word of a list |

The schema of the output is the wall: it has no field for free text but those that the server writes itself, and a result that does not fit is not given. Each result opens with a `notice`. A model can decode hexadecimal, so the notice names that case too.

## Limits

- Four calls at once, and 200 ms between the start of two. Most calls make two requests, so that keeps to the 10 a second that a gateway takes from one address.
- At most 50 items of a history, 20 when no limit is given. A gateway that sends more is refused.

## What CI runs

The root's `npm test` runs `mcp/src/*.test.ts` and its `npm run typecheck` reads the modules that these import, with no change to `.github/`. CI does not run what needs the MCP SDK: the process over stdio, the types of `server.ts` and `main.ts`, and the audit of the lock file of `mcp/`.

Proposed for a change of the workflows, which this row may not make: a job `mcp` in `ci.yml` with the steps below, and an entry for `/mcp` in `dependabot.yml`.

```yaml
- run: npm ci --no-audit --no-fund
- run: npm run build
- run: npm ci --prefix mcp --no-fund
- run: npm run --prefix mcp typecheck
- run: npm test --prefix mcp
- run: npm audit --prefix mcp --audit-level=low
```

## Faults planted

28 faults were planted, one at a time, and a test fails for each. Those named schema, settings and tools run in the root's `npm test`, and those named stdio in that of `mcp/`.

| Fault | The first test that fails |
|---|---|
| A refusal by the node is told as an error | tools, `says unknown when the answer is lost_before` |
| No look after a doubt | tools, `answers a client that tries again` |
| The bytes are sent a second time by itself | tools, `says unknown when the answer is lost_before` |
| Bytes for another chain are sent | tools, `refuses bytes for another chain before it sends them` |
| The operator's chain is passed over | tools, `refuses every call when the gateway is not of the chain` |
| Submitting works although it is not turned on | tools, `is refused unless the operator turns it on`; also over stdio |
| Any value but `off` turns submitting on | settings, `refuse a switch that is neither`; also over stdio |
| The signature is not checked | tools, `is not sent as a part of bytes that are no signed transaction` |
| Another interface is passed over | tools, `refuses a gateway of another interface` |
| A refusal repeats the value | schema, `names the field and never the value` |
| A refusal repeats the name of an unknown field | schema, `names the field and never the value` |
| A refusal repeats the name of an unknown tool | tools, `is not repeated when it is the name of a field or of a tool` |
| An id is taken without `tx:` | tools, `as hex is not sent, not repeated` |
| A private key is refused with no warning | tools, `as hex is not sent, not repeated`; also over stdio |
| The gateway's `detail` is passed on | tools, `does not come through the words or the reason of a refusal` |
| An unknown kind is passed on as text | tools, `comes in hexadecimal` |
| The output is not held to its schema | tools, `does not come through a cursor` |
| More items than asked for are passed on | tools, `does not come through a cursor` |
| A transaction that is not found is told as failed | tools, `never says that a transaction which is not found has failed` |
| The end of a call ends a submit under way | tools, `goes on to its end when the call is ended while the bytes leave` |
| No bound on the calls at once | tools, `is asked by four calls at once and no more` |
| No pace | tools, `is asked at a steady pace` |
| The submit tool is marked as read-only | tools, `says what each does to the chain` |
| The log holds the input | stdio, `serves a client of revision 2026-07-28` |
| The log holds a message that does not read | stdio, `writes nothing but messages to stdout` |
| What prints goes to stdout | stdio, `connects to nothing but the gateway` |
| The server contacts another address | stdio, `connects to nothing but the gateway` |
| Clients with a handshake are refused | stdio, `serves a client of revision 2025-11-25` |

Three of them passed at first. To end a call while its bytes leave, and to log a message that does not read, each got a test. The third asked a port that `fetch` refuses by itself, so it was planted again with another. One more fault, to leave out a look at the signal just before the sending, changed nothing: the read before it ends with the signal already. So that line went.

## What is not tested

- An AI client of a vendor, or a model that reads the descriptions. The tests use the client of the MCP SDK.
- macOS and Windows.
- A gateway behind `https`. The unit tests use such an address with a `fetch` of their own.
- A real node that answers with an unknown kind, event or reason.

## Risks

| Risk | Why it stands |
|---|---|
| A model puts `tx:` before a key, or `00` | No check can tell. The refusal and the description warn of it |
| A key that was pasted is known to the AI client and its provider | The server sees it only after them. The README says so |
| A model has a second payment signed in spite of the text | The signer decides. The server cannot see what a wallet signs |
| A gateway lies | It can say that a payment is in a block, or is not. The results say that it is the gateway's word. Row B10 lists what the SDK can check |
| A person approves bytes that they cannot read | The result names the signer, the nonce and the kind after the fact. A tool that decodes bytes before they are sent would help, and is not part of this row |

## Rollback

Reverting the row takes out `mcp/`, a line each in `vitest.config.ts` and `scripts/tsconfig.json`, and the lines of the documents. The SDK does not know of it.
