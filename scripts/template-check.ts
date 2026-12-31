/**
 * Run the CI template on this machine for each sample app, taken out of the
 * repository into one of its own: without the node's programs, with them, and
 * with a test that fails. No CI job runs this: the SDK's has no programs.
 *
 * Usage: npm run test:template -- <folder with the built programs and devnet.sh> [<example>...]
 *
 * It needs git, curl, tar, Node 22.18 or later and the network: the template
 * fetches the SDK from GitHub at the commit that it names.
 */

import { deepEqual, doesNotMatch, equal, match, ok } from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { copyTemplate, readTemplate, runJob } from './app-template.ts';

const [programs, ...asked] = process.argv.slice(2);
if (programs === undefined) {
  console.error('usage: npm run test:template -- <folder with the built programs and devnet.sh> [<example>...]');
  process.exit(2);
}
const sdk = join(import.meta.dirname, '..');
const folder = mkdtempSync(join(tmpdir(), 'cerebral-template.'));
const run = (command: string, args: string[], cwd = folder): string => execFileSync(command, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });

// The archive as the README of the template describes it.
const archive = join(folder, 'programs.tar.gz');
run('tar', ['--create', '--gzip', '--file', archive, '--directory', resolve(programs), 'cerebral-validator', 'cerebral-gateway', 'cerebral-faucet', 'devnet.sh']);
const setting = `file://${archive}#sha256=${createHash('sha256').update(readFileSync(archive)).digest('hex')}`;

/** A repository with the app and the template, cloned as a runner does it: only what is committed is there. */
function repositoryOf(example: string, name: string, isBroken: boolean): string {
  const mine = join(folder, `${name}-mine`);
  run(join(sdk, 'examples/take-out.sh'), [example, mine]);
  copyTemplate(join(sdk, 'templates/app-tests.yml'), mine);
  if (isBroken) {
    const test = join(mine, example, 'readme.live.ts');
    const text = readFileSync(test, 'utf8');
    ok(text.includes("run('Set up')"));
    writeFileSync(test, text.replace("run('Set up')", "run('No such heading')")); // it fails once the devnet runs
  }
  run('git', ['init', '--quiet'], mine);
  run('git', ['add', '--all'], mine);
  run('git', ['-c', 'user.name=test', '-c', 'user.email=test', 'commit', '--quiet', '--message', 'the app'], mine);
  const clone = join(folder, name);
  run('git', ['clone', '--quiet', mine, clone]);
  rmSync(mine, { recursive: true });
  return clone;
}

const SAY = 'Say that nothing is tested against a devnet';
const DEVNET = 'Test against a devnet';
const KEEP = 'Keep the logs of the devnet';

async function check(example: string, kind: 'without programs' | 'with programs' | 'with a test that fails'): Promise<void> {
  console.log(`\n${example}, ${kind}`);
  const name = `${example}-${kind.replaceAll(' ', '-')}`;
  const workspace = repositoryOf(example, name, kind === 'with a test that fails');
  const temp = join(folder, `${name}-temp`);
  mkdirSync(temp);
  const workflow = readTemplate(join(workspace, '.github/workflows/app-tests.yml'));
  const ran = await runJob(workflow, { workspace, temp, set: kind === 'without programs' ? {} : { CEREBRAL_NODE_PROGRAMS: setting }, say: (line) => console.log(`  ${line}`) });
  try {
    equal(ran.steps['Test what needs no network'], 'passed');
    match(ran.output, /Tests .*\d+ passed/);
    if (kind === 'without programs') {
      equal(ran.passed, true);
      deepEqual([ran.steps[SAY], ran.steps[DEVNET], ran.steps[KEEP]], ['passed', 'skipped', 'skipped']);
      match(ran.output, /^::warning title=Not tested against a devnet::/m);
      match(ran.summary, /Not tested against a devnet/);
    } else if (kind === 'with programs') {
      equal(ran.passed, true);
      deepEqual([ran.steps[SAY], ran.steps[DEVNET], ran.steps[KEEP]], ['skipped', 'passed', 'skipped']);
      match(ran.output, /the steps of the README/);
      doesNotMatch(ran.summary + ran.output, /Not tested against a devnet/); // Vitest writes a report of its own there
    } else {
      equal(ran.passed, false);
      deepEqual([ran.steps[SAY], ran.steps[DEVNET], ran.steps[KEEP]], ['skipped', 'failed', 'passed']);
      const logs = ran.uploaded.map((file) => basename(file)).sort();
      for (const log of ['faucet.log', 'follower.log', 'gateway.log', 'validator-0.log']) ok(logs.includes(log), `${log} is not among ${logs.join(', ')}`);
      for (const file of ran.uploaded) match(file, /\/cerebral-harness\.\w+\/logs\/[\w-]+\.log$/); // the logs alone, and no key
      console.log(`  kept ${logs.join(', ')}`);
    }
  } catch (error) {
    writeFileSync(join(folder, `${name}.log`), ran.output);
    console.error(`${ran.output.split('\n').slice(-60).join('\n')}\nAll that it printed is in ${join(folder, `${name}.log`)}`);
    throw error;
  }
}

for (const example of asked.length > 0 ? asked : ['debit-orders', 'savings-pot']) {
  for (const kind of ['without programs', 'with programs', 'with a test that fails'] as const) await check(example, kind);
}
rmSync(folder, { recursive: true });
console.log('\nthe steps of the template did what they say');
