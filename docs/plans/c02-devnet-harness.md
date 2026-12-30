# Queue row C02: a devnet for an app's tests

This is the design record of queue row C02: `@cerebral/sdk/devnet`, which starts a devnet of cerebral-node for a test, gives it a client and funded accounts, and stops it. The devnet is that of cerebral-node's `scripts/devnet.sh`, with the settings it had at `462029c`, the commit in `contract/SOURCE`.

The row's acceptance check: "A test starts the devnet through the harness, pays, stops it and finds no process left."

Its first users are the sample apps of rows C03 and C04, whose tests run through it, and the CI template of row C05.

## Acceptance evidence

| Part of the check | Evidence |
|---|---|
| A test starts the devnet, pays and stops it | The first test of `scripts/harness-check.ts`, run by `npm run test:harness` |
| No process is left | The same test. It takes the pids that the devnet names, those of its process group, its guard and every command that names its folder. All run before the stop, and none after it |

The log of a run is [`c02-live-run.txt`](./c02-live-run.txt). CI has no node, so `npm test` runs the same code against a stand-in script (`src/devnet-stand-in.ts`), whose programs only sleep.

## Where it stands in the package

| Option | For | Against |
|---|---|---|
| An export of the main entry | One import | An app's bundle takes in `node:child_process`, and React Native's bundler stops at it |
| A package of its own | Nothing of it in the SDK | A second version to keep in step, and a second thing to publish |
| A second entry of this package | One version, and apart from the main entry | The published package grows by 110 KB, most of it source maps |

The third is chosen. The main entry's files are byte for byte those of the build before this row. A test follows every import from `src/index.ts` and finds no module of Node.

The second entry imports `@cerebral/sdk` by name and does not hold a copy of it. The SDK remembers in memory which networks it read and which references it made, and refuses those of another copy. So a test, its app and the harness must share one.

## How it is stopped

What was wanted: the devnet stops when the test says so, when the start fails, when the test throws, and when the test process ends in any way. Nothing else is ever stopped.

| Option | Against |
|---|---|
| `devnet.sh down` | It needs somebody who is still there to call it. It takes up to 12 seconds |
| Handlers for `exit` and for signals | A handler changes how a signal ends the process, and test runners have their own. A worker thread gets no signals. Nothing answers SIGKILL |
| A guard process that holds a pipe from the test process | One more small process for each devnet |

The third is chosen. The system closes the pipe when the test process ends, whatever ended it. `stop` closes it too, so there is one way to end, and every test of `stop` also tests the way that a killed process takes.

The guard is a bash script in a session of its own, so Ctrl-C in a terminal does not reach it. It runs `devnet.sh up` in a new process group and ends the group by its number.

| Question | Answer |
|---|---|
| Can the number belong to somebody else by then? | No. The group's first process stays until the end, so the system gives its number to nobody |
| Why SIGKILL and not `down`? | The chain and its folder are thrown away. A program can put off every other signal |
| How does it know that all have ended? | It asks for the group until nobody is in it. A process that has ended and waits to be collected does not count, since some containers collect none |
| What does SIGKILL of the test process leave? | Nothing. The guard clears up in about a second |
| What does SIGKILL of both leave? | The seven programs, the group's first process and the folder. The README says how to find and end them. `stop` says it too when the guard alone was killed |

The folder has a name of its own, `cerebral-harness.` and six letters. `scripts/devnet-test.sh` makes `cerebral-devnet.` ones, and a person who clears up by hand should not take one for the other.

## Ports and folders

A devnet uses 12 of 80 ports. The harness takes a free block of 80 between 27080 and 32759, from a random one onwards. The numbers above are those that Linux gives to any program.

Two test files that look at one moment would both find a block free. So the harness first listens on the block's last port, which the devnet does not use, and keeps it while the devnet runs. The system lets one process have it and takes it back when that process ends. A lock file would stay after a crash.

A program that is not a harness can still take a port between the look and the start. The start then fails with `port_in_use` or with the program's own words.

`DEVNET_DIR` and `DEVNET_PORT` of the environment are not taken. The folder is deleted at the end, and one port for all would make the second devnet fail.

## The interface

| Choice | Reason |
|---|---|
| `startDevnet` with `stop`, and `withDevnet` around both | The first fits `beforeAll` and `afterAll` of any test runner, the second a script |
| Where the checkout is comes from an option or from the environment | A sample app's test then holds no path, and a CI job sets one variable |
| `bin` alone does, with `devnet.sh` beside the programs | A CI job can fetch built programs and needs no checkout |
| Two funded accounts, and `newAccount` for more | A payment needs two. The faucet pays once a second, so each more costs a second or two |
| New random keys at each start, funded by the faucet | It takes the way of an app on a test network, and no fixed key stands in the package |
| `signer`, and no enclave | `SafeSender` needs no more. The protocol of the enclave is provisional |
| No ready-made sender | Which store a sender has is what an app's test is about |
| `DevnetError` apart from `CerebralError` | An app's error handling never meets it, and the codes of the main entry stay as they are |
| Failures are told apart by the script's words | It has one exit status for all. When the words change, the code falls back to `start_failed`, with the same log |

## Faults planted

29 faults were planted, one at a time, and the unit tests catch each. The table names the first test that fails and how many do.

| Fault | Tests | The first of them |
|---|---|---|
| Stop ends the first process alone, not the group | 28 | gives its processes and its gateway, and none is left once it is stopped |
| Stop uses SIGTERM, which a program may ignore | 28 | gives its processes and its gateway, and none is left once it is stopped |
| Stop does not wait for the guard | 13 | gives its processes and its gateway, and none is left once it is stopped |
| The guard ends without clearing | 20 | gives its processes and its gateway, and none is left once it is stopped |
| The guard is not told of the test's end | 27 | gives its processes and its gateway, and none is left once it is stopped |
| The folder is left | 19 | gives its processes and its gateway, and none is left once it is stopped |
| `keepFolder` is passed over | 1 | keeps the folder with its logs when asked to |
| No claim on the block of ports | 1 | a port in use, before the script runs |
| The ports are not probed | 1 | a port in use, before the script runs |
| The claim is not given back | 2 | passes the settings on, and takes none but those it names from the environment |
| A failed start is not stopped | 6 | a program that ends |
| The script's exit status is ignored | 3 | the time |
| A time-out comes without the programs' logs | 1 | the time |
| The whole log is in the error | 1 | gives the end of a long log alone |
| The signal is not listened to | 1 | a start that is called off |
| `DEVNET_DIR` of the environment wins | 1 | passes the settings on, and takes none but those it names from the environment |
| `DEVNET_IDENTITY` of the environment passes | 1 | passes the settings on, and takes none but those it names from the environment |
| A running devnet holds the test process up | 1 | by its own end, which the devnet does not hold up |
| A stop that failed is not told | 2 | says how to clear up when what stops it was killed |
| The guard ignores SIGTERM | 1 | stops when its guard is told to end |
| A devnet whose accounts get no money goes on | 1 | stops the devnet when an account is not funded |
| `withDevnet` does not stop after a throw | 2 | stops after the work of withDevnet, whether it ends well or throws |
| The stop's failure hides the test's error | 1 | tells both when the work throws and the stop fails |
| `faucet_window` ends the start | 1 | waits for the turn of the faucet, and looks for a payment whose answer was lost |
| The faucet is asked again after faucet_timeout | 1 | waits for the turn of the faucet, and looks for a payment whose answer was lost |
| The scheme is passed over | 1 | gives a client of the chain and two funded accounts that sign |
| The money is not waited for | 1 | ends the wait for funds when it is called off |
| An account signs without the domain | 1 | gives a client of the chain and two funded accounts that sign |
| The main entry takes in the harness | 2 | exports the names of its interface, values and types, and no other |

One more passed: accounts that are asked for at once did not wait for one another. They need not, since the faucet sends one away and the harness asks again. So the code for it went.

## What is not tested

- macOS. The guard is written for bash 3.2, and was run with bash 5.3 on Linux.
- A container whose first process collects no ended processes.
- `port_in_use` in the real script's words, since the harness finds a taken port before the script does. The words are tested through the stand-in.
- A build by cargo through the harness. The live runs took built programs.

## Risks

| Risk | Why it stands |
|---|---|
| The devnet script changes what it prints | The harness reads its lines for the gateway, the chain and the pids. `npm run test:harness` finds it, and no CI job of this repository does |
| Somebody without access to cerebral-node cannot use it | The node is not public. The README says so |
| A busy machine starts too slowly | `waitSeconds` gives it longer |

## Rollback

Reverting the row takes out the second entry and its files. The main entry does not know of them.
