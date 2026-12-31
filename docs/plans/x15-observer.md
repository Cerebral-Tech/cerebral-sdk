# Queue row X15: an observer that names patterns

This is the design record of queue row X15: an observer of the chain that finds patterns by plain rules, and answers questions about them through the MCP server of row C06. What it says of the gateway holds at the commit in `contract/SOURCE`.

The row: "Observer dAI, an observer that watches the event stream for abuse patterns and answers questions through the MCP server, labelled as centralised inference on testnet."

The acceptance check: "Detectors flag each seeded abuse pattern in a replayed event stream. Questions through the MCP server are answered via a model interface tested with a fake model."

No live model is part of this row. There is no key, no call to a provider and no package of one.

## Acceptance evidence

| Part of the check | Evidence |
|---|---|
| Each seeded pattern in a replayed stream | `mcp/src/observer/observer.test.ts`, in the root's `npm test`, over a chain that `mcp/test/replay.ts` writes and serves as a gateway does |
| Questions through the MCP server, with a fake model | `mcp/test/observer.test.ts`, in `npm test` of `mcp/`: a real MCP client asks the built server over stdio. The models are in `mcp/test/fake-models.ts` |
| Real transactions | `npm run test:observer-devnet` in `mcp/`: signed transactions make all eight patterns on a devnet, and a second process finds the same. The log is [`x15-live-run.txt`](./x15-live-run.txt) |

## The parts

| Part | File in `mcp/src/observer/` | What it does | What it cannot do |
|---|---|---|---|
| Patterns | `patterns.ts` | Turns blocks into findings, by rules | Read the network, the clock or a random number |
| Observer | `observer.ts` | Follows the chain, reads each transaction, keeps the findings in memory | Sign, send or write a file |
| Answers | `answers.ts` | Chooses the facts for a question, has a model word them, and holds the words to the facts | Add a finding |
| Tools | `tools.ts` | Three read-only tools of the MCP server | Change anything |

## 1. The patterns

Every rule counts things that a block holds. One window serves all: the last 600 blocks, some 10 minutes at one block a second. A block has no time of its own, so the rules count blocks.

| Pattern | The rule | Looks the same and is harmless | How to stay below it |
|---|---|---|---|
| `tiny_payments` | One account signs 20 instant payments, or receives 20, each of an amount no higher than the fee paid for it | A meter that pays by use, tips, a test | Pay one unit more than the fee, go slower, use more accounts |
| `fan_out_from_new_account` | An account whose first transaction is in the window pays 10 different accounts | Wages or a prize draw from an account made for it | Sign one transaction and wait 600 blocks, or pay 9 from each account |
| `circle` | A payment goes through 3 to 5 different accounts and back to the first, each step later than the one before and of 90 to 100 percent of its amount | A savings club, friends who settle debts | A circle of 6, a step that keeps 11 percent, a wait of 600 blocks, or more than 10 fitting payments into one account to hide the step |
| `refund_series` | One account signs 10 refunds | A shop that calls a product back | Refund by plain payments |
| `dispute_series` | 3 held payments to one account, or from one, become disputed: the receiver refused, or did not answer in time | A shop with a late delivery, a buyer with bad luck | Accept the third, or use another account |
| `held_payments_called_back` | 5 held payments from one account, or to one, are asked back | A shop that is out of stock, a buyer who changes an order | Use other accounts, or go slower |
| `debit_at_limit_at_once` | One payee takes 90 percent or more of the limit of a period within 10 blocks of the signing, under debit orders of 3 different payers | A subscription whose first fee is its limit | Wait 11 blocks, or take 89 percent |
| `new_accounts_from_one_funder` | One account pays 10 accounts, and each signs its first transaction after that, within 600 blocks of the payment | A faucet, an employer, a shop that opens accounts for its customers. The faucet of the test network shows this pattern whenever it is busy | Fund each account from another, or wait |

- A threshold is a choice, and no measured rate of abuse stands behind it, since this chain has none yet. Each is a number that a person counts in seconds and that one honest user rarely reaches in 10 minutes. They stand in one table of the code.
- "Tiny" is held to the fee, because a payment that costs more than it carries is odd on any network and at any price.
- One debit order collected at its limit is what every subscription does on its first day. So three payers are asked for.
- An account is "new" by its nonce: the chain numbers the transactions of an account from 0. No list of accounts is needed.
- There is no score, no weight and no sum over patterns.

## 2. The same input gives the same findings

- A pattern is looked for when something is added to it. It holds when the last 600 blocks hold enough.
- It is reported once for each account in each period of 600 blocks, counted from block 1. So one that goes on is reported again in the next period, and no finding depends on when the observer started.
- What a rule looks at lies at most 1800 blocks back: a period, a window, and the time between a funding and a first transaction. An observer that is to report from block N therefore reads from block N - 1800 and drops what it finds before N. It then finds what one that read everything finds. Random chains test this for many N.
- `followBlocks` of the SDK gives every block once and in order, each held to its parent. A block that was missed is read by its height. The rules refuse a block that does not follow the last.
- What a transaction refers to, such as a debit order, is read by its id. It never changes, so it does not matter when it is read.
- A restart reads the 1800 blocks again. Nothing is on disk. At the pace of a follower, 5 requests a second, that takes some 6 minutes, and the answers say so.
- A finding is named by its block and its place in it, such as `finding:1234-1`. It is the same name after every replay.

| Kept in memory | At most |
|---|---|
| Entries of one rule | those of 600 blocks, and 50,000 |
| Findings | the last 1000 |
| Transactions that others refer to | the last 5000 |

A finding names its transactions, up to the newest 40, their blocks and the accounts. Anybody can look each up with `get_transaction`.

## 3. The model

```ts
interface AnswerModel {
  word(request: ModelRequest, signal: AbortSignal): Promise<unknown>;
}
```

It gets a question and facts, and gives sentences, each with the facts that it rests on. Code chooses the facts by the fields of the tool, and never by the words of the question.

The model sees no account and no transaction id. It gets `A1`, `T1` and `F1`, and code puts the real ones back. So a provider learns less of who paid whom, and an id that is not there stands out.

Its words are refused as a whole when one of these fails:

| Check | Against |
|---|---|
| Sentences of a bounded number and length, each with a fact | An answer from nowhere |
| Each fact and each name in the words was given to it | An invented finding or transaction |
| Each number in the words stands in the facts | An invented amount or count |
| No long hexadecimal, link, address of mail or markup | An account to pay, a page to open |
| No word that accuses, and none that asks for a key or for money | See section 4, and a hijacked model |

What is refused is not shown. The answer is then worded by code from the same facts, and says that the model's words were refused, and by which check. The same happens when the model fails or takes longer than 20 seconds, and when there is none, as now.

**What code cannot see.** Words that use the right facts and say a wrong thing about them, such as "F1 is harmless", or a number in letters. So the findings stand beside the words in every answer, made by code alone.

### Text by strangers

| Where a stranger can write | What the model gets |
|---|---|
| `reference` and `commitment` of a transaction | Nothing |
| A kind or an event that the server does not know | A count |
| The gateway's `detail` | Nothing |
| The question, into which a person may paste anything | The question, marked as such, with addresses and ids replaced. One that may hold a private key is refused before that |

So text from the chain has no way to the model. The tests put orders into each of these places, look for them in what the model got, and also let the model obey them, to see what the checks do then.

## 4. Words and people

- A finding says that a pattern was seen. It never says what an account is. The list of forbidden words is held against this server's own texts too.
- Every result carries a label: it is centralised inference on a testnet, by one operator, no part of the chain's consensus, and it may be wrong.
- Every finding carries its harmless reading.

An account is a pseudonym of a person, and its payments are personal data for whoever can link it. A public chain cannot take them back. This is done:

| Measure | Effect |
|---|---|
| Nothing is written to a disk or a log | No second record outlives the process |
| Only the last 1000 findings are kept | Old ones can be made again from the chain, by whoever has a reason |
| No profile of an account, no sum over its findings | It cannot be ranked |
| No names, no addresses of the internet, no data from outside the chain | Nothing links an account to a person |
| The model gets stand-ins | See above |

A live model would send questions to its provider. Who operates one must settle that first, with the people whose questions they are.

Nothing acts on a finding: no account is blocked, and no list is handed on.

## 5. The tools

The observer runs in the process of the MCP server when `CEREBRAL_OBSERVER=on`, and the server then lists three more tools. `CEREBRAL_OBSERVER_FROM` names the first block to report from. Without it that is 600 blocks before the present one.

| Tool | Takes | Gives |
|---|---|---|
| `get_observer_status` | nothing | What it has seen and how far behind it is |
| `list_findings` | `pattern`, `account`, `before`, `limit` up to 20 | Findings, newest first |
| `ask_observer` | `question`, and `account` or `finding` | An answer with its evidence |

| Case | What the answers say |
|---|---|
| The observer has blocks to read | `catching_up`, with both heights |
| The gateway's node is behind, or the chain stands still | `gateway_behind` |
| No answer from the gateway | `gateway_gone`. The findings in memory are still given |
| An answer that does not hold | `cannot_read`. The observer stays at that block, tries again and skips nothing |
| Another chain at the same address | It forgets everything and starts anew |

Limits: it reads each transaction, at half of what a gateway takes from one address. So it keeps up with some 5 transactions a second. Above that it falls behind and says so. Each AI client that starts a server starts an observer of its own.

## Faults planted

50 faults were planted, one at a time, and a test fails for each.

| Fault | The first test that fails |
|---|---|
| Tiny: one unit over the fee counts | `tiny_payments: 20 of the fee or less` |
| Tiny: 19 are enough | `tiny_payments: 20 of the fee or less` |
| Tiny: 21 are needed | `brings up each seeded pattern, from the events alone` |
| The window is a block longer | `the window: the last 600 blocks and not one more` |
| The window is a block shorter | `the window: the last 600 blocks and not one more` |
| Fan-out: an old account counts | `gives the same by blocks read by height, and after a stream that broke in the middle` |
| Fan-out: one receiver twice counts as two | `fan_out_from_new_account: 10 accounts, and the first transaction in the window` |
| Circle: there and back counts | `circle: 3 to 5 accounts, in order, and 90 to 100 percent of each step` |
| Circle: 6 accounts count | `circle: 3 to 5 accounts, in order, and 90 to 100 percent of each step` |
| Circle: 89 percent counts | `circle: 3 to 5 accounts, in order, and 90 to 100 percent of each step` |
| Circle: a step may grow | `circle: 3 to 5 accounts, in order, and 90 to 100 percent of each step` |
| Circle: the order in time is not looked at | `circle: 3 to 5 accounts, in order, and 90 to 100 percent of each step` |
| Circle: only the newest payment is tried | `circle: found behind 9 other payments that fit, and names its steps in order` |
| Refunds: 9 | `refund_series: 10` |
| Disputes: only those refused | `brings up each seeded pattern, from the events alone` |
| Called back: 4 | `held_payments_called_back: 5 of either side` |
| Debit: 11 blocks | `debit_at_limit_at_once: 90 percent, 10 blocks, 3 payers` |
| Debit: 2 payers | `debit_at_limit_at_once: 90 percent, 10 blocks, 3 payers` |
| Debit: several collections are not summed | `debit_at_limit_at_once: 90 percent, 10 blocks, 3 payers` |
| Funder: old accounts count | `gives the same by blocks read by height, and after a stream that broke in the middle` |
| A pattern is reported each time | `a pattern that goes on is reported once in each` |
| A pattern is reported once for ever | `a pattern that goes on is reported once in each` |
| A gap in the blocks is taken | `refuses a block that does not follow` |
| It looks back over two windows alone | `needs all of the blocks before it that it reads` |
| No bound on the entries | `keeps no more than its window and its bound` |
| Findings before the first block are given | `finds the same again from any block on, and reads the blocks before it` |
| The observer starts at its first block | `finds the same again from any block on, and reads the blocks before it` |
| A transaction it cannot read is skipped | `is waited for at a transaction that it does not give, and nothing is skipped` |
| The place of a transaction is not checked | `is not believed when a transaction is not what its id says, or not where the block has it` |
| The content of a transaction is not checked | `is not believed when a transaction is not what its id says, or not where the block has it` |
| Another chain keeps the old findings | `that serves another chain makes it forget and begin anew` |
| A gateway that is behind counts as live | `is told apart, and the findings stay` |
| Findings are kept without end | `forgets the oldest finding past its bound, and says so` |
| A model is not timed | `that hangs is waited for until its time is over` |
| Unknown names in the words pass | `is not shown when it invents: a finding that is not there, in the words alone` |
| Unknown cites pass | `is not shown when it invents: a finding that is not there, among those it cites` |
| Numbers are not checked | `is not shown when it invents: a number that no fact has` |
| Separators hide a number | `is not shown when it invents: a number made of two that are there` |
| A sentence needs no fact | `is not shown when it invents: nothing to stand on` |
| Accusations pass | `is not shown when it invents: an accusation` |
| Orders pass | `is not shown when it was hijacked: to pay` |
| Hidden letters pass | `is not shown when it invents: an accusation cut by a hidden letter` |
| Letters are not normalised | `is not shown when it invents: an accusation in other letters` |
| The model sees the ids | `is answered by the words of an honest model, with the real ids and the findings beside the` |
| Ids in a question reach the model | `shows the model no account, no id and no reference, and only the facts that code chose` |
| The label is gone from the answers | `give the status with how far behind it is` |
| A key in a question reaches the model | `that may hold a private key goes nowhere` |
| An error of the model is quoted | `that hangs is waited for until its time is over` |
| The observer runs although it is off | `without the switch there is no observer and no tool of it` |
| The observer goes on when the input ends | `the program ends at once with its input` |

Three passed at first and got a test: a finding that is named among the cites alone, a number that a separator cuts into two known ones, and an observer that goes on when the input ends.

## What is not tested

- A language model. How often one words an answer that passes the checks is not known. Where it fails them, code words the answer.
- An answer in a language with letters that are not Latin is refused, and code words it in English. The words that accuse are listed in English and Afrikaans alone.
- A gateway over the internet, a chain with thousands of transactions a block, and a run of hours.
- The real rate of any pattern. This chain has no users yet.

## Risks

| Risk | Why it stands |
|---|---|
| A number of one fact is put to another | Each number must be among the facts, and not in its place. The findings stand beside the words |
| The words are right and mislead | See section 3 |
| Somebody reads a finding as a verdict | The label, the harmless reading and the choice of words are all that stands against it |
| An abuser reads the rules | They are public, and the table says how each is evaded. Rules that nobody may know could not be checked by the people they are about |
| The gateway lies | A transaction must hash to its id and stand where its block has it, and blocks must follow one another. That a block is the chain's own is the gateway's word, as in row B10 |
| The reads of the observer use `inTurn`, which the SDK does not export | It makes them wait for their turn. Without it they would crowd out the other calls |

## Rollback

Without `CEREBRAL_OBSERVER=on` nothing of it runs. Reverting the row takes out `mcp/src/observer/`, its tests, three settings of `run.ts` and the lines of the documents.
