# A CI template for your app

[`app-tests.yml`](./app-tests.yml) is a workflow for GitHub Actions. It tests an app that is built on `@cerebral/sdk`: first what needs no network, and then against a devnet that runs on the runner itself.

**The second part does not run today.** A devnet needs the built programs of cerebral-node. That repository is not public, and nobody publishes the programs yet. Until you have them, the workflow runs the tests that need no network. It then prints a warning on the page of the run that nothing was tested against a devnet, and passes.

## Use it

1. Copy `app-tests.yml` to `.github/workflows/` of your repository.
2. Give your `package.json` two scripts:

   | Script | What it runs |
   | --- | --- |
   | `test:offline` | The tests that need no network |
   | `test` | The tests that start a devnet with [`@cerebral/sdk/devnet`](../README.md#test-an-app-against-a-devnet) |

3. Commit both, and open a pull request.

To see it with an app that has both, take one of the [examples](../examples/README.md#take-an-example-out) out of this repository. `take-out.sh` writes the two scripts.

## The one setting

`CEREBRAL_NODE_PROGRAMS` stands near the top of the file and is empty. Once you have the programs, give it their address and their hash:

```yaml
CEREBRAL_NODE_PROGRAMS: 'https://<where>/<file>.tar.gz#sha256=<64 hexadecimal digits>'
```

- The archive has `cerebral-validator`, `cerebral-gateway`, `cerebral-faucet` and `devnet.sh` at its top, built for Linux on x86-64. This makes one:

  ```bash
  tar -czf programs.tar.gz -C <folder> cerebral-validator cerebral-gateway cerebral-faucet devnet.sh
  sha256sum programs.tar.gz
  ```

- The runner starts these programs, so the hash is part of the setting. Another file than the one you meant fails the run before anything of it is started.
- The address must be open to the runner without a login. The workflow uses no secret, so that a pull request from a fork runs in the same way.
- With the setting there, a devnet that cannot start fails the run. It never falls back to the first part alone.

## What it does

| Step | What to know |
| --- | --- |
| Build the SDK | The SDK is not on npm yet, so it is fetched from its public repository at a fixed commit and built. Once it is published, delete this step and put `npm ci` into the next one |
| Test what needs no network | `npm run test:offline` |
| Say that nothing is tested against a devnet | Only while the setting is empty: a warning and a line in the summary of the run |
| Test against a devnet | `npm test`, for up to 45 minutes. The two sample apps took two to five minutes each on a busy machine with 8 processors |
| Keep the logs of the devnet | Only when a run with a devnet fails. They stay for 14 days as `devnet-logs` |

- A green mark while the setting is empty says nothing of a chain. When your repository requires this check before a merge, know that it passes in that state.
- A new push to a branch ends the run of the push before it, on `main` too. So not every commit of `main` is tested.
- The devnet deletes its folder when it stops. To keep the logs, your tests pass `keepFolder` when `DEVNET_KEEP` is 1, as the examples do:

  ```typescript
  await withDevnet({ keepFolder: process.env['DEVNET_KEEP'] === '1' }, async ({ gateway }) => { /* ... */ });
  ```

- The workflow may read your repository and nothing else. Each action is named by its commit.
- To run it on macOS or on a runner of your own, change `runs-on`. That was not tried.

## How it is tested

`npm run test:template -- <folder with the programs>` in the root of this repository takes both examples out, puts the template into each, and runs its steps on your machine as they stand in the file: without the programs, with them, and with a test that fails. `npm test` checks the rights, the pinned actions, the limits and the step that fetches the programs. It has not run on GitHub itself.
