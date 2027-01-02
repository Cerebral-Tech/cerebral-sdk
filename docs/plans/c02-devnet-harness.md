# Queue row C02: a devnet for an app's tests

This is the design record of queue row C02: `@cerebral/sdk/devnet`, which starts a devnet of cerebral-node for a test, gives it a client and funded accounts, and stops it. The devnet is that of cerebral-node's `scripts/devnet.sh`, with the settings it had at `462029c`, the commit in `contract/SOURCE`. The last live run took the programs of `2612376`, whose script is the same.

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
| What does SIGKILL of the test process leave? | Nothing. The guard clears up in about a second, also when the test process ended before the guard had begun. Only between the making of the folder and the start of the guard does an empty folder stay |
| Which signals does the guard mind? | It sets its traps before it starts anything. PIPE has one too, since its first word may find nobody. None is set to be ignored, which the script and the node's programs would inherit |
| What of a program that leaves its group? | It is not stopped. None of the node's does |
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
| `stop_failed` and `folder_left` | The first asks for a hand at once, the second only leaves files |
| `DevnetError` apart from `CerebralError` | An app's error handling never meets it, and the codes of the main entry stay as they are |
| Failures are told apart by the script's words | It has one exit status for all. When the words change, the code falls back to `start_failed`, with the same log |

## What the review found

The independent review of `a4cf53b` found ten points. The tests for nine of them were written first and failed on that code. The tenth is a sentence of the README.

| Point | What the new test said before the fix |
|---|---|
| The guard died at its first word when the test process was gone, and left the devnet | `nothing is left: not in 10 seconds` |
| An abort in the tick of the call was lost | `it did not fail` |
| A guard that ended early led to the advice `kill -KILL -- -0`, the caller's own group | No words of its own for the case |
| `rate_limited` ended `newAccount` | `did not fund 00d4607c...: rate_limited` |
| A missing `TMPDIR` kept the ports and threw the system's error | `ENOENT` in place of `start_failed` |
| `ps -o pgid=,args=` prints one column on BSD | The message had that form |
| `waitSeconds: 100000` passed the check | `it did not fail` |
| A folder that could not be deleted was told as processes that may run | `stop_failed` in place of `folder_left` |
| `require` led to the types of `import`, for both entries | The map of `package.json` had one `types` for the two |
| SIGKILL before the guard's start leaves an empty folder | The README did not say so |

With the last but one, TypeScript 5.9 takes both entries from a CommonJS and from an ES module file under `node16` and `nodenext`. The code of the main entry is still byte for byte what it was.

The second review asked for four more changes.

| Point | What it is now |
|---|---|
| A gateway that asks for a wait of 100 s made a start take that long | The 60 s bound every request and every pause, and the last refusal is the error's `cause` |
| The command for a guard that ended early found itself | It finds only what names the folder |
| `AggregateError` stood in the README alone | The comments of `launch` and `startDevnet` name it |
| Types for `require` make an object of one kind of import an error in a file of the other | The changelog says so, and why |

## Faults planted

After the review 52 faults were planted, one at a time, the reviewer's 12 among them, and the unit tests catch each. The table names the first test that fails and how many do.

| Fault | Tests | The first of them |
|---|---|---|
| Stop ends the first process alone, not the group | 36 | gives its processes and its gateway, and none is left once it is stopped |
| Stop uses `SIGTERM`, which a program may ignore | 37 | gives its processes and its gateway, and none is left once it is stopped |
| Stop does not wait for the guard | 18 | gives its processes and its gateway, and none is left once it is stopped |
| The guard ends without clearing | 26 | gives its processes and its gateway, and none is left once it is stopped |
| The guard is not told of the test's end | 35 | gives its processes and its gateway, and none is left once it is stopped |
| The folder is left | 24 | gives its processes and its gateway, and none is left once it is stopped |
| `keepFolder` is passed over | 1 | keeps the folder with its logs when asked to |
| No claim on the block of ports | 1 | a port in use, before the script runs |
| The ports are not probed | 1 | a port in use, before the script runs |
| A failed start is not stopped | 8 | a program that ends |
| The script's exit status is ignored | 3 | the time |
| A time-out comes without the programs' logs | 1 | the time |
| The whole log is in the error | 1 | gives the end of a long log alone |
| The signal is not listened to | 2 | a start that is called off |
| `DEVNET_DIR` of the environment wins | 1 | passes the settings on, and takes none but those it names from the environment |
| `DEVNET_IDENTITY` of the environment passes | 1 | passes the settings on, and takes none but those it names from the environment |
| A running devnet holds the test process up | 1 | by its own end, which the devnet does not hold up |
| A stop that failed is not told | 3 | says so when it cannot tell that all have ended |
| The guard ignores `SIGTERM` | 2 | leaves the signals of the script and its programs as they are |
| A devnet whose accounts get no money goes on | 1 | stops the devnet when an account is not funded |
| `withDevnet` does not stop after a throw | 2 | stops after the work of withDevnet, whether it ends well or throws |
| The stop's failure hides the test's error | 1 | tells both when the work throws and the stop fails |
| `faucet_window` ends the start | 1 | waits for the turn of the faucet, and looks for a payment whose answer was lost |
| The faucet is asked again after `faucet_timeout` | 1 | waits for the turn of the faucet, and looks for a payment whose answer was lost |
| The scheme is passed over | 1 | gives a client of the chain and two funded accounts that sign |
| The money is not waited for | 2 | goes on when the gateway has had too many requests |
| An account signs without the domain | 1 | gives a client of the chain and two funded accounts that sign |
| The main entry takes in the harness | 2 | exports the names of its interface, values and types, and no other |
| The claim is not given back | 3 | passes the settings on, and takes none but those it names from the environment |
| The claim stays when a probe finds a port taken | 1 | a port in use, before the script runs |
| The gateway's and the p2p ports are not probed | 1 | a port in use, before the script runs |
| A stop that failed advises a wrong group | 2 | says so when it cannot tell that all have ended |
| A folder that is left is not told | 1 | tells a folder that is left from processes that are |
| A group that outlives the kills is not told | 1 | says so when it cannot tell that all have ended |
| The folder is not named by its full path | 1 | names its folder by its one full path |
| The guard is not detached | 1 | by a signal to its whole group, as Ctrl-C sends it |
| Ended processes count as running | 1 | does not count a process that has ended and that nobody collects |
| A start called off during funding is told in other words | 1 | ends the wait for funds when it is called off |
| Every refusal of the faucet is waited out | 1 | stops the devnet when an account is not funded |
| The client is not held to the network | 1 | holds the client to the network of the genesis file |
| 1 KB of output is kept | 1 | reads what the script printed before many other words |
| The traps stand after the start | 26 | gives its processes and its gateway, and none is left once it is stopped |
| An abort while ports are looked for is lost | 1 | a start that is called off at once, or while it looks for ports |
| A guard that ended early advises group 0 | 1 | a guard that ends before it started anything |
| `rate_limited` ends the start | 1 | goes on when the gateway has had too many requests |
| A missing `TMPDIR` keeps the claim | 1 | no folder for temporary files |
| A missing `TMPDIR` is told raw | 1 | no folder for temporary files |
| 100000 seconds pass | 1 | a setting that is none |
| A left folder is told as left processes | 1 | tells a folder that is left from processes that are |
| `require` gets the ESM types | 1 | gives each kind of import the types of its own kind |
| PIPE is ignored for the script and the programs | 1 | leaves the signals of the script and its programs as they are |
| TERM is ignored for the script and the programs | 1 | leaves the signals of the script and its programs as they are |

Two more passed. Without the guard's own trap for PIPE, bash 5.3 still runs its EXIT trap when the signal ends it, so the devnet is stopped all the same. The trap stays for a bash that does not. And PIPE ignored in the guard alone reaches no program, since the group sets its own trap.

One of the first round passed too: accounts that are asked for at once did not wait for one another. They need not, since the faucet sends one away and the harness asks again. So the code for it went.

## What is not tested

- macOS. The guard is written for bash 3.2, and was run with bash 5.3 on Linux.
- A container whose first process collects no ended processes.
- The advice for `ps` on macOS or BSD. Its options are those of POSIX, but for `-ww`.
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
