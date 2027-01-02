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
| Answers | `answers.ts` | Chooses the facts for a question, writes the sentences, and has a model choose their order | Add a finding, or show a word of a model |
| Tools | `tools.ts` | Three read-only tools of the MCP server | Change anything |

## 1. The patterns

Every rule counts things that a block holds. One window serves all: the last 600 blocks, some 10 minutes at one block a second. A block has no time of its own, so the rules count blocks.

| Pattern | The rule | What else looks the same | How to stay below it |
|---|---|---|---|
| `tiny_payments` | One account signs 20 instant payments, or receives 20, each of an amount no higher than the fee paid for it | A meter that pays by use, tips, a test | Pay one unit more than the fee, go slower, use more accounts |
| `fan_out_from_new_account` | An account whose first transaction is in the window pays 10 different accounts, at once or held | Wages or a prize draw from an account made for it | Sign one transaction and wait 600 blocks, or pay 9 from each account |
| `circle` | An instant payment goes through 3 to 5 different accounts and back to the first, each step later than the one before and of 90 to 100 percent of its amount | A savings club, friends who settle debts | A circle of 6, a step that keeps 11 percent, a wait of 600 blocks, more than 10 fitting payments into one account to hide the step, or more than 100 of any size, or held payments |
| `refund_series` | One account signs 10 refunds | A shop that calls a product back, a school or a club that pays fees back | Refund by plain payments |
| `dispute_series` | 3 held payments to one account, or from one, become disputed: the receiver refused, or did not answer in time | A shop with a late delivery, a buyer with bad luck | Accept the third, or use another account |
| `held_payments_called_back` | 5 held payments from one account, or to one, are asked back | A shop that is out of stock, a buyer who changes an order | Use other accounts, or go slower |
| `debit_at_limit_at_once` | One payee takes 90 percent or more of the limit of one period, in that period and within 10 blocks of the signing, under debit orders of 3 different payers | A subscription whose first fee is its limit | Wait 11 blocks, or take 89 percent |
| `new_accounts_from_one_funder` | One account pays 10 accounts at once, and each signs its first transaction after that, within 600 blocks of the payment | A faucet, an employer, a shop that opens accounts for its customers. The faucet of the test network shows this pattern whenever it is busy | Fund each account from another, or wait |

- Held payments count for the fan-out and for the two rules about them. They do not count as tiny, in a circle or for a funder, since the money has not moved yet. Who pays by held payments alone stays out of those three.
- A finding is made when a rule is met, so its count is the least. The words say "at least".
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
| All of it | some 400 MB at worst, by a measurement of the review at these bounds. A few MB while the chain makes no more than some 5 transactions a second, so that a window holds some 3000. On a busier chain the observer falls behind, and its window still holds all transactions of 600 blocks |
| Transactions that others refer to | the last 5000 |

A finding names its transactions, up to the newest 40, their blocks and the accounts. Anybody can look each up with `get_transaction`.

## 3. The model

```ts
interface AnswerModel {
  choose(request: ModelRequest, signal: AbortSignal): Promise<unknown>;
}
```

It gets a question, facts and a list of choices, and gives names out of that list: `{ "mention": ["F2", "F2.rule", "status"] }`. **It writes no text.** Code writes every sentence, and puts them in the order that the model gave.

The first version let a model write sentences and held them to the facts and to lists of forbidden words. A review got "To settle F1, pay 600 to A1" and "A1 is safe to trade with" through, and code then put the real address in place of `A1`. No list of words ends that, so the text of a model is gone and the lists with it.

| Choice | The sentence that code writes |
|---|---|
| `F1` | What was seen, whether the rule counts the account that was asked about, and what else looks the same |
| `F1.rule` | The rule |
| `F1.evidence` | The blocks and the first and last transaction that it names |
| `account` | What the chain says of the account now |
| `status` | Which blocks were judged |

| What the model could still do | What stops it |
|---|---|
| Name what is not there, name one twice, add a text, give nothing or too much | The whole choice is dropped, and the answer has every finding, the newest first. `refusedFor` says why |
| Leave a finding out | The answer counts those that it does not mention, and all stand beside it |
| Leave out that there are older ones | Code says so whenever an answer does not have all that fit, and the field `older` too. Otherwise somebody could push a finding out of sight with ten newer ones, which cost little |
| Leave out that there is no finding | Code says that first, whatever was chosen |
| Give a detail and hide the finding | Code puts the finding before its detail |
| Hang | It has 20 seconds. Two questions at most are with it at once, outside the turns of all other calls, and one more is answered by code |

**What is left to it** is the order, and which finding a reader sees first. Whoever hijacks a model gets that and no more.

The model sees no account and no transaction id. It gets `A1`, `T1` and `F1`. A provider would still get the question, the balance and the nonce of the account that is asked about, the heights, counts, roles and patterns of the findings. A balance with a nonce, or a height with a pattern, can point to one account on a public chain. So these are stand-ins against a careless look, and no anonymity.

### Text by strangers

| Where a stranger can write | What the model gets |
|---|---|
| `reference` and `commitment` of a transaction | Nothing |
| A kind or an event that the server does not know | A count |
| The gateway's `detail` | Nothing |
| The question, into which a person may paste anything | The question, marked as such, with addresses and ids replaced. One that may hold a private key is refused before that |

The tests put orders into each of these places, look for them in what the model got, and let a model obey one that a person pasted. It has no room to pass it on.

## 4. Words and people

- A finding says that a pattern was seen. It never says what an account is: not that somebody did wrong, and not that somebody can be trusted.
- Where an account is asked about, each finding says whether the rule counts that account, or whether it only took part and another is counted. A buyer with one dispute is not the shop with three.
- Where no finding names it, the answer says that none is kept that does, that one who joined later is not named, and how many findings are no longer kept. It does not say that nothing was seen.
- Every result carries a label: it is centralised inference on a testnet, by one operator, no part of the chain's consensus, and it may be wrong.
- Every finding has what else looks the same beside it.

An account is a pseudonym of a person, and its payments are personal data for whoever can link it. A public chain cannot take them back. This is done:

| Measure | Effect |
|---|---|
| Nothing is written to a disk or a log | No second record outlives the process |
| Only the last 1000 findings are kept | Old ones can be made again from the chain, by whoever has a reason |
| No profile of an account, no sum over its findings | It cannot be ranked |
| No names, no addresses of the internet, no data from outside the chain | Nothing links an account to a person |
| The model gets stand-ins | See section 3 for what they do not hide |

A live model would send its provider what section 3 names. Who operates one must settle that first, with the people whose questions they are.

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
| Its first block lies beyond the end of the chain | `not_begun`, with the name of the setting |
| The gateway's node is behind, or the chain stands still | `gateway_behind` |
| No answer from the gateway | `gateway_gone`. The findings in memory are still given |
| An answer that does not hold | `cannot_read`. The observer stays at that block, tries again and skips nothing |
| Another chain at the same address | It forgets everything and starts anew |

Limits: it reads each transaction, at half of what a gateway takes from one address. So it keeps up with some 5 transactions a second. Above that it falls behind and says so. Each AI client that starts a server starts an observer of its own. It ends with its client: at once with the input, and within two seconds when nobody reads the output or a line is too long. For that the server watches its transport, which the MCP SDK closes in each of these cases and not when it puts one server object in place of another.

## Faults planted

50 faults were planted in the first version, one at a time, and a test failed for each. Nine of them were in the checks of a model's words, which are gone. The other 41:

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
| The model sees the ids | `is answered by the words of an honest model, with the real ids and the findings beside the` |
| Ids in a question reach the model | `shows the model no account, no id and no reference, and only the facts that code chose` |
| The label is gone from the answers | `give the status with how far behind it is` |
| A key in a question reaches the model | `that may hold a private key goes nowhere` |
| An error of the model is quoted | `that hangs is waited for until its time is over` |
| The observer runs although it is off | `without the switch there is no observer and no tool of it` |
| The observer goes on when the input ends | `the program ends at once with its input` |

### After the review

The review tried 13 faults of its own and 11 passed. Those that still have a place are among the 37 below, planted in the code that followed. A test fails for each.

| Fault | The first test that fails |
|---|---|
| A choice that is not there passes | `has no say when it gives a finding that is not there` |
| Text beside the choices passes | `has no say when it gives a sentence beside its choices` |
| The same choice twice passes | `has no say when it gives one thing twice` |
| Any number of choices passes | `has no say when it gives more than twelve, all of them there` |
| What a model leaves out is not counted | `can be answered with each thing that a model may choose, and the sentence is complete by i` |
| A detail comes without its finding | `can be answered with each thing that a model may choose` |
| A model can leave out that there is no finding | `about an account takes the findings that it is in, and what the chain says of it now` |
| What else looks the same is left out | `is answered by code where there is no model, and no account is judged for want of a findin` |
| It is not said that an account only took part | `about an account says whether the rule counts it or it only took part` |
| One that took part counts as the counted one | `about an account says whether the rule counts it or it only took part` |
| No finding reads as none was seen | `about an account takes the findings that it is in, and what the chain says of it now` |
| Forgotten findings are not told | `about an account with no finding claims no more than is known` |
| Later accounts are not told of | `about an account with no finding claims no more than is known` |
| The count is not said to be the least | `say that a pattern was seen, and that the count is the least` |
| The model sees the ids | `shows the model no account, no id and no reference, and only the facts that code chose` |
| A model works within the turns of all calls | `that hangs holds up no other call` |
| No bound on the questions with a model | `that hangs holds up no other call, and is asked no more than twice at once` |
| A place with the model is not given back | `in ordinary words is taken` |
| A model has 200 seconds | `has 20 seconds when nothing else is set, and the gateway 5 for its status` |
| The status waits for 60 seconds | `has 20 seconds when nothing else is set, and the gateway 5 for its status` |
| Catching up is told as up to date | `is said in words that fit the state` |
| A fault of the server is blamed on the gateway | `fits its form, and a fault of the server is not blamed on the gateway` |
| A first block beyond the end is not told | `is that it has not begun, where its first block lies beyond the end of the chain` |
| Live though 500 blocks behind | `counts as live up to 5 blocks behind, and no further` |
| Reads do not wait for their turn | `reads transactions at the pace of a follower` |
| Findings are kept without end | `keeps a thousand when nothing else is set` |
| Circle: an account twice | `circle: no account twice` |
| Circle: held payments count | `circle: held payments do not count` |
| Circle: every payment is looked at | `circle: looks at the 100 newest payments into an account, and takes no long time over more` |
| Tiny: held payments count | `tiny_payments: held payments do not count` |
| Debit: what is taken adds up over periods | `debit_at_limit_at_once: 90 percent, 10 blocks, 3 payers` |
| Phrase: other words start the count anew | `is seen as twelve words with a sentence for each word, in a question too` |
| Phrase: 13 words are needed | `is seen as twelve words` |
| Phrase: a row of another language is not seen in a value | `is seen in a question as in a value, but for words that no list has` |
| Phrase: a word of the list is missing | `misses no phrase of the list, whose words are those of the standard` |
| The end of the connection is passed over | `the program ends at once with its input, while it follows the chain` |
| The observer goes on after its client | `the program ends at once with its input, while it follows the chain` |

Three passed at first and got a test: more than twelve choices that are all there, a detail that hides its finding, and a model that works within the turns of other calls.

## What is not tested

- A language model. How often one gives a choice that holds is not known. Where it does not, the answer has every finding.
- Answers are in English alone, whatever the language of the question.
- A recovery phrase of another language in a question. The English list is known, and in the other tools any twelve words in a row count.
- A phrase that is told with a sentence for each word, such as "the 1 is legal, the 2 is winner". A question counts as one when 12 words of the list stand within 16 in a row. A wider count took ordinary questions for a phrase, since the list has words such as "that" and "can".
- An output that is closed while the server has nothing to write. It learns of that with its next message, and observes on until then or until its input ends.
- A gateway over the internet, a chain with thousands of transactions a block, and a run of hours.
- The real rate of any pattern. This chain has no users yet.

## Risks

| Risk | Why it stands |
|---|---|
| The order of an answer misleads | A model can put a small finding first. It cannot hide that there are others |
| A gateway invents a dispute | A dispute that opens for want of an answer is an event with no transaction. The observer takes the event, and does not ask whether that payment was made. `get_transaction` with the payment that the finding names shows it |
| Somebody reads a finding as a verdict | The label, what else looks the same, and the choice of words are all that stands against it |
| An abuser reads the rules | They are public, and the table says how each is evaded. Rules that nobody may know could not be checked by the people they are about |
| The gateway lies | A transaction must hash to its id and stand where its block has it, and blocks must follow one another. That a block is the chain's own is the gateway's word, as in row B10 |
| The reads of the observer use `inTurn`, which the SDK does not export | It makes them wait for their turn. Without it they would crowd out the other calls |

## Rollback

Without `CEREBRAL_OBSERVER=on` nothing of it runs. Reverting the row takes out `mcp/src/observer/`, its tests, three settings of `run.ts` and the lines of the documents.
