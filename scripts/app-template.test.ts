import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { parseYaml, readTemplate, runJob, type Ran, type Step } from './app-template.ts';

const root = join(import.meta.dirname, '..');
const file = join(root, 'templates/app-tests.yml');
const text = readFileSync(file, 'utf8');
const workflow = readTemplate(file);
const steps = workflow.jobs['test']?.steps as Step[];
const PROGRAMS = ['cerebral-validator', 'cerebral-gateway', 'cerebral-faucet', 'devnet.sh'];
const GET = 'Get the programs of the node';
const OFFLINE = 'Test what needs no network';
const TEST = 'Test against a devnet';
const SAY = 'Say that nothing is tested against a devnet';
const KEEP = 'Keep the logs of the devnet';

let folder: string;
beforeEach(() => void (folder = mkdtempSync(join(tmpdir(), 'cerebral-app-template.'))));
afterEach(() => rmSync(folder, { recursive: true }));

/** An archive of small scripts in place of the programs, and the setting that names it. */
function archiveOf(names: string[], within = ''): string {
  const from = join(folder, 'from', within);
  mkdirSync(from, { recursive: true });
  for (const name of names) {
    writeFileSync(join(from, name), '#!/bin/sh\n');
    chmodSync(join(from, name), 0o755);
  }
  const archive = join(folder, 'programs.tar.gz');
  execFileSync('tar', ['-czf', archive, '-C', join(folder, 'from'), '.']);
  return `file://${archive}#sha256=${createHash('sha256').update(readFileSync(archive)).digest('hex')}`;
}
/** Run some steps in an app whose `npm test` is `script`, and whose `npm run test:offline` is `offline`. */
async function run(only: string[], setting: string, script = 'true', offline = 'true'): Promise<Ran> {
  const [workspace, temp] = [join(folder, 'app'), join(folder, 'temp')];
  for (const made of [workspace, temp]) mkdirSync(made);
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ private: true, scripts: { test: script, 'test:offline': offline } }));
  return runJob(workflow, { workspace, temp, only, set: { CEREBRAL_NODE_PROGRAMS: setting } });
}

test('the template has the least rights, no secret, and each action at a commit', () => {
  expect(workflow.permissions).toEqual({ contents: 'read' });
  expect(Object.keys(workflow.on)).toEqual(['pull_request', 'push']); // and not pull_request_target, which gives a stranger's code the rights of the repository
  expect(Object.keys(workflow.jobs['test'] ?? {})).toEqual(['runs-on', 'timeout-minutes', 'steps']);
  expect(text).not.toMatch(/secrets|GITHUB_TOKEN|github\.token/i);
  const used = text.split('\n').filter((line) => /\buses:/.test(line));
  expect(used).toHaveLength(3);
  for (const line of used) expect(line).toMatch(/uses: actions\/[\w-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  for (const step of steps.filter(({ uses }) => uses?.startsWith('actions/checkout@'))) expect(step.with).toMatchObject({ 'persist-credentials': 'false' });
  expect(steps.find(({ name }) => name === 'Build the SDK')?.env?.['SDK_COMMIT']).toMatch(/^[0-9a-f]{40}$/);
});

test('no value from GitHub reaches a script, and a stranger cancels no run of others', () => {
  for (const { name, run: script = '' } of steps) expect([name, script.includes('${{')]).toEqual([name, false]);
  expect(text).toMatch(/^  group: app-tests-\$\{\{ github\.ref \}\}$/m); // the pull request's own, where head_ref is a name that a fork chooses
});

test('a script that the app does not have fails the run', async () => {
  expect(steps.filter(({ run: script = '' }) => script.includes('--if-present'))).toEqual([]);
  const [workspace, temp] = [join(folder, 'app'), join(folder, 'temp')];
  for (const made of [workspace, temp]) mkdirSync(made);
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ private: true }));
  const ran = await runJob(workflow, { workspace, temp, only: [OFFLINE], set: { CEREBRAL_NODE_PROGRAMS: '' } });
  expect([ran.steps[OFFLINE], ran.passed]).toEqual(['failed', false]);
});

test('the actions are at the commits of the repository of the SDK itself', () => {
  const own = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
  for (const { uses = '' } of steps) if (/checkout|setup-node/.test(uses)) expect(own).toContain(uses);
});

test('there is one setting, which is empty', () => {
  expect(workflow.env).toEqual({ CEREBRAL_NODE_PROGRAMS: '' });
});

test('each step that can hang has a time limit, and they fit into that of the job', () => {
  const limits = steps.filter(({ run: script, name }) => script !== undefined && name !== SAY).map((step) => Number(step['timeout-minutes']));
  expect(limits.every((limit) => limit >= 10)).toBe(true);
  // The usual time of the first steps is a few minutes. The devnet's step must end before the job does, or no log is kept.
  expect(Number(steps.find(({ name }) => name === TEST)?.['timeout-minutes']) + 20).toBeLessThanOrEqual(Number(workflow.jobs['test']?.['timeout-minutes']));
});

test('without the programs it says that nothing is tested against a devnet, and passes', async () => {
  const ran = await run([SAY, GET, TEST, KEEP], '', 'exit 1');
  expect(ran.steps).toEqual({ [SAY]: 'passed', [GET]: 'skipped', [TEST]: 'skipped', [KEEP]: 'skipped' });
  expect(ran.passed).toBe(true);
  expect(ran.output).toMatch(/^::warning title=Not tested against a devnet::CEREBRAL_NODE_PROGRAMS is empty/m);
  expect(ran.summary).toMatch(/^### Not tested against a devnet$/m);
});

test('with the programs it tests against them, and says nothing of a test that was left out', async () => {
  const ran = await run([SAY, GET, TEST, KEEP], archiveOf(PROGRAMS), 'ls "$DEVNET_BIN" && echo "keep=$DEVNET_KEEP" && test -d "$TMPDIR"');
  expect(ran.steps).toEqual({ [SAY]: 'skipped', [GET]: 'passed', [TEST]: 'passed', [KEEP]: 'skipped' });
  for (const name of [...PROGRAMS, 'keep=1']) expect(ran.output).toContain(name);
  expect([ran.summary, ran.output.includes('::warning')]).toEqual(['', false]);
});

test('a test without a network that fails fails the run, and no devnet is started after it', async () => {
  const ran = await run([OFFLINE, SAY, GET, TEST, KEEP], archiveOf(PROGRAMS), 'true', 'exit 1');
  expect(ran.steps).toMatchObject({ [OFFLINE]: 'failed', [GET]: 'skipped', [TEST]: 'skipped' });
  expect(ran.passed).toBe(false);
});

test('a test that fails fails the run and keeps the logs, and no key', async () => {
  const devnet = '"$TMPDIR/cerebral-harness.abc123"';
  const ran = await run([SAY, GET, TEST, KEEP], archiveOf(PROGRAMS), `mkdir -p ${devnet}/logs ${devnet}/data && touch ${devnet}/logs/gateway.log ${devnet}/faucet.key ${devnet}/data/key && exit 1`);
  expect(ran.steps).toMatchObject({ [TEST]: 'failed', [KEEP]: 'passed' });
  expect(ran.passed).toBe(false);
  expect(ran.uploaded).toEqual([join(folder, 'temp/devnets/cerebral-harness.abc123/logs/gateway.log')]);
});

test.each([
  ['another file than the one that was agreed on', () => archiveOf(PROGRAMS).replace(/.$/, (digit) => (digit === '0' ? '1' : '0')), /FAILED|did NOT match/],
  ['a setting without a hash', () => archiveOf(PROGRAMS).split('#')[0] as string, /::error::CEREBRAL_NODE_PROGRAMS is not of the form/],
  ['a setting that is a word', () => 'yes', /::error::CEREBRAL_NODE_PROGRAMS is not of the form/],
  ['plain http', () => `http://127.0.0.1:1/a.tar.gz#sha256=${'ab'.repeat(32)}`, /not supported|disabled/i],
  ['an archive without a program', () => archiveOf(PROGRAMS.slice(1)), /::error::The archive has no program cerebral-validator at its top/],
  ['an archive with a folder around them', () => archiveOf(PROGRAMS, 'bin'), /::error::The archive has no program/],
])('fails, and does not go on without a devnet, for %s', async (_, setting, why) => {
  const ran = await run([SAY, GET, TEST], setting());
  expect(ran.steps).toEqual({ [SAY]: 'skipped', [GET]: 'failed', [TEST]: 'skipped' });
  expect(ran.output).toMatch(why);
});

test('the template stands where GitHub does not run it here', () => {
  expect(existsSync(join(root, '.github/workflows/app-tests.yml'))).toBe(false);
});

test('the reader takes the YAML of the template and refuses any other', () => {
  expect(parseYaml("a:\n  - b: 'x: y' # why\n    c: [d, e]\n  - run: |\n      one\n\n        two\nf: # what\n")).toEqual({ a: [{ b: 'x: y', c: ['d', 'e'] }, { run: 'one\n\n  two\n' }], f: '' });
  for (const other of ['a: "b"', 'a: >\n  b', 'a: *b', 'a: {b: c}', 'a: 1\na: 2', 'a:\n    b: 1\n  c: 2', 'a: b: c', '- a: 1\nb: 2']) expect(() => parseYaml(other), other).toThrow('does not know');
});

test('the runner refuses an expression, an action or a setting of a step that it does not know', async () => {
  const job = (step: object) => ({ ...workflow, jobs: { test: { 'runs-on': '', 'timeout-minutes': '1', steps: [{ name: 'x', ...step }] } } }) as typeof workflow;
  const options = { workspace: folder, temp: join(folder, 'temp') };
  for (const step of [{ if: 'always()', run: 'true' }, { env: { A: '${{ secrets.A }}' }, run: 'true' }, { uses: 'somebody/thing@1' }, { run: 'false', 'continue-on-error': 'true' }]) await expect(runJob(job(step), options)).rejects.toThrow('does not know');
});
