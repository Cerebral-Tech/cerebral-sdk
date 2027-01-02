# Queue row C05: a CI template for an app's tests

This is the design record of queue row C05: `templates/app-tests.yml`, a workflow for GitHub Actions that an outside developer copies into the repository of their app.

The row's acceptance check: "`actionlint` passes on the template, and its steps run locally for C03 and C04."

## Acceptance evidence

| Part of the check | Evidence |
|---|---|
| `actionlint` passes | actionlint 1.7.12, the version of `lint.yml`, with shellcheck on the path. It was run by hand, since `actionlint` in `lint.yml` looks at `.github/workflows/` alone |
| Its steps run locally for C03 and C04 | `npm run test:template`, below |

Each row is one run of all the steps, in the app's own repository made by `take-out.sh`:

| App | Run | Test what needs no network | Say that nothing is tested | Test against a devnet | Keep the logs |
|---|---|---|---|---|---|
| `debit-orders` | without programs | passed, 23 s | passed | skipped | skipped |
| `debit-orders` | with programs | passed, 24 s | skipped | passed, 138 s | skipped |
| `debit-orders` | with a test that fails | passed, 31 s | skipped | failed, 8 s | passed |
| `savings-pot` | without programs | passed, 8 s | passed | skipped | skipped |
| `savings-pot` | with programs | passed, 8 s | skipped | passed, 193 s | skipped |
| `savings-pot` | with a test that fails | passed, 8 s | skipped | failed, 14 s | passed |

With a test that fails, seven logs were kept, one for each program, and no other file. The programs were those of cerebral-node at `2612376`.

## What an outsider has and has not

A devnet needs the built programs of cerebral-node. The node's repository is not public, and no place has the programs. So today no outsider can run the second half of this workflow.

| Option | Against |
|---|---|
| Wait with the template until the programs are published | An app has tests that need no network, and they can run today |
| Fail without the programs | Every run of every app is red, for a reason that its developer cannot mend |
| Pass without a word | A green mark then reads as a test against a chain |
| Pass, and say in the run what was not tested | A repository that requires the check merges on it. The README says so |

The last is chosen. The run has a warning on its page and a line in its summary.

## The setting

`CEREBRAL_NODE_PROGRAMS` is one text with the address of an archive and its SHA-256. The runner starts what is in the archive, so an address without a hash is refused. It stands in the file and not in the settings of the repository, so that a change of it is reviewed like any other. No login is supported: a secret would not reach a pull request from a fork, and that run would then test less than others.

With the setting there, nothing falls back. A download that fails, another hash or a missing program fails the run.

## The SDK

The SDK is not on npm. The template fetches it from the public repository at `5d7c195`, builds it and installs it into the app. The commit has `@cerebral/sdk/devnet` and the sender as they were approved. Whoever publishes the SDK has to take that step out.

## Limits and logs

| Choice | Reason |
|---|---|
| 45 minutes for the step with the devnet, 75 for the job | A step that is out of time fails, and the next one keeps the logs. A job that is out of time ends at once. The two apps took two to five minutes each here |
| `DEVNET_KEEP`, which the two apps now read | The harness deletes the devnet's folder when it stops, with the logs. It has the option `keepFolder` and no variable for it |
| Only `logs/` is uploaded | The folders beside it hold the devnet's keys. They are worth nothing, and still nobody should get used to keys in an artifact |
| `ubuntu-24.04`, Node 22.22.2 and the hashes of the actions | Those of this repository's own workflows |

## The local run

`scripts/app-template.ts` reads the steps from the file and runs them as a runner does: with `bash --noprofile --norc -eo pipefail`, in a clone that has only what is committed, with an environment of its own, and with the time limits. It evaluates the conditions of the steps.

It knows only the YAML, the expressions, the actions and the parts of a step that the template uses, and refuses any other. So a `continue-on-error` that somebody adds fails the test instead of being passed over. Its reading of the file was compared with that of PyYAML and is the same.

Three things stand in for GitHub: the checkout is a clone, Node is that of the machine, and an upload is a list of files. All else is run as it stands, also the fetch of the SDK from GitHub and the download of the programs, from a `file:` address.

`take-out.sh` now takes the tests that need no network along, installs Vitest for them, and writes the scripts `test` and `test:offline`. Before that an app outside this repository had no test that could run without a devnet.

## Faults planted

24 faults were planted one at a time, and a test of `scripts/app-template.test.ts` fails for each.

| Fault | Tests | The first of them |
|---|---|---|
| Nothing says that no devnet was tested against | 1 | without the programs it says that nothing is tested against a devnet, and passes |
| The summary does not say it either | 1 | without the programs it says that nothing is tested against a devnet, and passes |
| The warning comes also when a devnet was tested against | 7 | with the programs it tests against them, and says nothing of a test that was left out |
| The devnet's tests are left out although the programs are there | 2 | with the programs it tests against them, and says nothing of a test that was left out |
| A failure against the devnet passes | 1 | a test that fails fails the run and keeps the logs, and no key |
| A failure against the devnet is allowed | 10 | without the programs it says that nothing is tested against a devnet, and passes |
| A failure without a network passes | 1 | a test without a network that fails fails the run, and no devnet is started after it |
| The hash of the programs is not checked | 1 | fails, and does not go on without a devnet, for another file than the one that was agreed on |
| A setting without a hash is taken | 6 | with the programs it tests against them, and says nothing of a test that was left out |
| The programs come by plain http | 1 | fails, and does not go on without a devnet, for plain http |
| A missing program is not told | 2 | fails, and does not go on without a devnet, for an archive without a program |
| The keys of the devnet are uploaded with the logs | 1 | a test that fails fails the run and keeps the logs, and no key |
| No log is kept when a run fails | 2 | with the programs it tests against them, and says nothing of a test that was left out |
| The devnet does not keep its folder | 1 | with the programs it tests against them, and says nothing of a test that was left out |
| The devnets are not where the logs are looked for | 2 | with the programs it tests against them, and says nothing of a test that was left out |
| The workflow may write | 1 | the template has the least rights, no secret, and each action at a commit |
| A stranger's code runs with the rights of the repository | 1 | the template has the least rights, no secret, and each action at a commit |
| An action is named by its version alone | 1 | the template has the least rights, no secret, and each action at a commit |
| The token stays in the checkout | 1 | the template has the least rights, no secret, and each action at a commit |
| The job ends before the devnet's step is out of time | 1 | each step that can hang has a time limit, and they fit into that of the job |
| The setting has an address in it | 1 | there is one setting, which is empty |
| The SDK is fetched from a branch | 1 | the template has the least rights, no secret, and each action at a commit |
| The runner passes over a part of a step that it does not know | 1 | the runner refuses an expression, an action or a setting of a step that it does not know |
| The runner goes on after a failure | 8 | a test without a network that fails fails the run, and no devnet is started after it |

## Findings

| Finding | Smallest fix |
|---|---|
| The harness has no variable for `keepFolder`, so each app has to read one itself to keep the logs in CI | `DEVNET_KEEP=1` in `src/devnet-process.ts`, beside `DEVNET_BIN` and `DEVNET_WAIT` |
| The SDK cannot be installed from its repository by `npm install <git address>`, since nothing builds it then | A `prepare` script, or the first version on npm |
| Nobody can test against a devnet from outside | An archive of the programs with its hash, in the form that the setting takes |

## What is not tested

- GitHub itself. The workflow has not run there, so the three stand-ins above, the warning on the page and the time limits of GitHub are not seen.
- A step that runs out of its 45 minutes.
- A download by `https`. The local run takes a `file:` address.
- A slow runner of GitHub. The times are of a busy machine with 8 processors, and a runner has 4.
- macOS and arm64.
- An app that is not one of the two samples.

## Rollback

Reverting the row takes out `templates/`, the two scripts and their test, and puts `take-out.sh` back. The published package does not have the template.
