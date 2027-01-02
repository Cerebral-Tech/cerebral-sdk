# Installing the SDK from git

The SDK is not on npm, so an app installs it from this repository. `npm install github:Cerebral-Tech/cerebral-sdk#<commit>` ended without an error and left a package with no `dist/`, whose first import failed. This records how that was mended.

## The choice

| Option | Against |
|---|---|
| `dist/` in git | A build in each change, which nobody reads and which can differ from its source |
| A built package on a release page | It needs a release for each commit that somebody wants, and a release is a person's act |
| `prepack` | npm runs it for `npm pack` and `npm publish`, and not for a dependency from git |
| `prepare` | It runs at each `npm ci` here too, and at each `npm install` that links this folder |

The last is chosen. npm clones the repository, installs the development dependencies in the clone, runs `prepare` and packs what `files` names. The app gets none of those dependencies.

`scripts/prepare.mjs` builds where a file that `exports` names is missing, and else does nothing. So it is right for the four ways in which it runs:

| When | What it does |
|---|---|
| An app installs from git | Builds, since git holds no build |
| `npm ci` in a new checkout, and in CI | Builds, in some 2 seconds. CI builds once more in a step of its own |
| `mcp/`, an example or an app links the folder | Nothing, where it is built. A build at each link would delete files that another program may be reading |
| The folder is linked before `npm ci` was run in it | Fails and says so. npm 12 runs no script of a link, and stays silent |

It does not look at the age of a build. After a change of the source `npm run build` is needed, as before.

## What npm does by version

Tried on 2026-12-31 with Node 22.23.4 and `scripts/install-check.ts`, from a bare clone on the same machine.

| | npm 10.9.9 | npm 11.21.3 | npm 12.2.3 |
|---|---|---|---|
| Installs from git | yes | yes | only with `allow-git=root` |
| Runs `prepare` of a dependency from git | yes | yes, with a warning that names `allowScripts` | yes |
| The same with `ignore-scripts=true` | yes | not tried | no, and with no error |
| Runs `prepare` of a linked folder | yes | yes | no |

An install by `github:` with no SSH key worked with npm 10 and 12, although the lock file names an SSH address.

## Holding it

- `scripts/prepare.test.ts`, in `npm test`, runs the script in a folder of its own with a builder that only writes files.
- `npm run test:install` installs the last commit from git into a new app, uses both entries by `import` and `require` and by their types, installs the app again by its lock file, and links a checkout, `mcp/` included. No CI job runs it.

Eleven faults were planted, one at a time, and a test fails for each. In `npm test`: no `prepare`, a build each time, a look at one file alone, silence without the tools, an exit status of 0 after a problem, the status of the build or its files not looked at, and for the references a kept one that is never known and any that is taken. In `npm run test:install`: `prepack` in place of `prepare`, and `dist` left out of `files`.

## Not tested

pnpm, yarn and bun. Windows and macOS. An install by `github:` of a commit that has the script, since none is pushed.

## Rollback

Without the script in `package.json` an install from git leaves no build again. Nothing else depends on it.
