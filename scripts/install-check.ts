/**
 * Install the package from git into a new app, as the README says, and use it:
 * from a bare clone of this repository on this machine, so nothing is pushed.
 * It takes the last commit and not what is changed since. No CI job runs it.
 *
 * Usage: npm run test:install
 *
 * NPM_CLI names the npm-cli.js of another npm than the one of this Node. npm
 * fetches the development dependencies, so it needs the network or a warm cache.
 */

import { equal, match, notEqual, ok } from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';

const root = join(import.meta.dirname, '..');
const cli = process.env['NPM_CLI'] ?? join(dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
if (!existsSync(cli)) {
  console.error('No npm beside this Node. Set NPM_CLI to the npm-cli.js of an npm.');
  process.exit(2);
}
const work = mkdtempSync(join(tmpdir(), 'cerebral-install-check.'));
after(() => rmSync(work, { recursive: true, force: true }));

/** The environment of a person who runs npm by hand: nothing of the npm that runs this. */
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^npm_(?!config_(cache|registry)$)/i.test(name) && name !== 'NODE_ENV'));
const npm = (cwd: string, ...args: string[]) => {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args, '--no-audit', '--no-fund'], { cwd, env, encoding: 'utf8' });
  return { status, output: stdout + stderr };
};
const version = Number.parseInt(execFileSync(process.execPath, [cli, '--version'], { encoding: 'utf8' }), 10);
/** npm 12 installs nothing from git unless it is allowed to. */
const allow = version >= 11 ? ['--allow-git=root'] : [];

const git = (...args: string[]): string => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
const bare = join(work, 'sdk.git');
git('clone', '--quiet', '--bare', root, bare);
const commit = git('rev-parse', 'HEAD');
const source = `git+file://${bare}#${commit}`;

function newApp(name: string): string {
  const app = join(work, name);
  mkdirSync(app);
  writeFileSync(join(app, 'package.json'), '{ "private": true, "type": "module" }\n');
  return app;
}
/** Use each entry of the package from an app, by both kinds of import, and hold its types to a use. */
function use(app: string): void {
  writeFileSync(join(app, 'use.mjs'), `import { randomReference } from '@cerebral/sdk';
import { startDevnet } from '@cerebral/sdk/devnet';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const all = [randomReference, startDevnet, require('@cerebral/sdk').randomReference, require('@cerebral/sdk/devnet').startDevnet];
console.log(all.map((one) => typeof one).join(), randomReference().length);`);
  equal(execFileSync(process.execPath, ['use.mjs'], { cwd: app, encoding: 'utf8' }).trim(), 'function,function,function,function 64');
  writeFileSync(join(app, 'use.ts'), "import { GatewayClient, type Gateway } from '@cerebral/sdk';\nexport const read = (gateway: GatewayClient): Promise<Gateway.ChainStatus> => gateway.getChainStatus();\n");
  writeFileSync(join(app, 'tsconfig.json'), '{ "compilerOptions": { "strict": true, "noEmit": true, "module": "NodeNext", "target": "ES2022", "types": [] }, "files": ["use.ts"] }');
  execFileSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', app], { stdio: 'inherit' });
}

test('an app installs a commit from git and uses it', (t) => {
  const app = newApp('from-git');
  const { status, output } = npm(app, 'install', ...allow, source);
  equal(status, 0, output);
  use(app);
  const sdk = join(app, 'node_modules', '@cerebral', 'sdk');
  equal(existsSync(join(sdk, 'src')), false); // what the package's files name, and no more
  ok(!existsSync(join(app, 'node_modules', 'tsup')), 'the app got the development dependencies');
  t.diagnostic(`npm ${version}, ${commit}`);

  // Somebody else installs the app by its lock file.
  rmSync(join(app, 'node_modules'), { recursive: true });
  const again = npm(app, 'ci', ...allow);
  equal(again.status, 0, again.output);
  use(app);
});

test('npm 12 refuses git until it is allowed, as the README says', { skip: version < 12 }, () => {
  const { status, output } = npm(newApp('not-allowed'), 'install', source);
  notEqual(status, 0);
  match(output, /EALLOWGIT/);
});

test('a checkout is built by npm ci, and to link it builds nothing again', () => {
  const checkout = join(work, 'checkout');
  git('clone', '--quiet', bare, checkout);

  // Linked before it is installed, it cannot build. npm 12 runs no script of a link, so it says nothing.
  if (version < 12) {
    const { status, output } = npm(newApp('too-early'), 'install', checkout);
    notEqual(status, 0);
    match(output, /Run npm ci in that folder first/);
  }

  const { status, output } = npm(checkout, 'ci');
  equal(status, 0, output);
  const file = join(checkout, 'dist', 'index.js');
  const { mtimeMs } = statSync(file);

  const app = newApp('linked');
  const linked = npm(app, 'install', checkout);
  equal(linked.status, 0, linked.output);
  use(app);
  const server = npm(join(checkout, 'mcp'), 'ci');
  equal(server.status, 0, server.output);
  const types = npm(join(checkout, 'mcp'), 'run', 'build');
  equal(types.status, 0, types.output);
  equal(statSync(file).mtimeMs, mtimeMs);

  // A folder that is copied with its build and without its tools does as well.
  const copy = join(work, 'copy');
  cpSync(checkout, copy, { recursive: true, filter: (path) => !/\/(node_modules|\.git)$/.test(path) });
  const fromCopy = npm(newApp('linked-to-a-copy'), 'install', copy);
  equal(fromCopy.status, 0, fromCopy.output);
  equal(readFileSync(join(copy, 'dist', 'index.js'), 'utf8'), readFileSync(file, 'utf8'));
});
