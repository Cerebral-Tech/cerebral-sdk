/**
 * Reads templates/app-tests.yml and runs its steps on this machine, as a runner
 * of GitHub Actions would. The steps come from the file, so what is tested here
 * is what a developer copies.
 *
 * It knows the YAML and the expressions that the template uses, and refuses any
 * other, so that nothing of the template is passed over.
 */

import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

type Yaml = string | Yaml[] | { [name: string]: Yaml };
export interface Step {
  name: string;
  if?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
  env?: Record<string, string>;
  'timeout-minutes'?: string;
}
export interface Workflow {
  on: Record<string, Yaml>;
  permissions: Record<string, string>;
  defaults: { run: { shell: string } };
  env: Record<string, string>;
  jobs: Record<string, { 'runs-on': string; 'timeout-minutes': string; steps: Step[] }>;
}

/** The part of YAML that the template uses: maps, lists of maps, plain texts, 'quoted' ones, [a, b] and | blocks. */
export function parseYaml(text: string): Yaml {
  const lines = text.split('\n');
  let at = 0;
  const refuse = (line: number): never => {
    throw new Error(`Line ${line} of the template has YAML that this reader does not know: ${lines[line - 1]}`);
  };
  const indentOf = (line: string): number => line.length - line.trimStart().length;
  const skip = (): string | undefined => {
    while (at < lines.length && /^\s*(#.*)?$/.test(lines[at] as string)) at += 1;
    return lines[at];
  };
  const scalar = (value: string): Yaml => {
    const quoted = /^'([^']*)'( +#.*)?$/.exec(value);
    if (quoted) return quoted[1] as string;
    const plain = value.replace(/ +#.*$/, '');
    if (/^\[[\w, ]*\]$/.test(plain)) return plain.slice(1, -1).split(',').map((one) => one.trim());
    return /^["'&*!|>%@`{[]/.test(plain) || /: |:$/.test(plain) ? refuse(at) : plain;
  };
  const block = (parent: number): string => {
    const taken: string[] = [];
    while (at < lines.length && (lines[at]?.trim() === '' || indentOf(lines[at] as string) > parent)) taken.push(lines[at++] as string);
    const indent = Math.min(...taken.filter((line) => line.trim() !== '').map(indentOf));
    return `${taken.map((line) => line.slice(indent)).join('\n').trimEnd()}\n`;
  };
  const node = (indent: number): Yaml => {
    const isItem = (line: string): boolean => line.trimStart().startsWith('- ');
    if (isItem(lines[at] as string)) {
      const list: Yaml[] = [];
      for (let line = skip(); line !== undefined && indentOf(line) === indent && isItem(line); line = skip()) {
        lines[at] = line.replace('- ', '  ');
        list.push(node(indent + 2));
      }
      return list;
    }
    const map: { [name: string]: Yaml } = {};
    for (let line = skip(); line !== undefined && indentOf(line) === indent && !isItem(line); line = skip()) {
      const [, name, value = ''] = /^\s*([\w-]+):(?: +(.*))?$/.exec(line) ?? [];
      at += 1;
      if (name === undefined || name in map) return refuse(at);
      if (value === '|') map[name] = block(indent);
      else if (value !== '' && !value.startsWith('#')) map[name] = scalar(value);
      else {
        const next = skip();
        map[name] = next !== undefined && indentOf(next) > indent ? node(indentOf(next)) : '';
      }
    }
    return map;
  };
  skip();
  const all = node(0);
  return skip() === undefined ? all : refuse(at + 1);
}

export const readTemplate = (file: string): Workflow => parseYaml(readFileSync(file, 'utf8')) as unknown as Workflow;

/** The parts of a step. Another one, such as continue-on-error, can change what a failure means. */
const KNOWN = new Set(['name', 'if', 'uses', 'run', 'with', 'env', 'timeout-minutes']);

export interface Ran {
  /** What became of each step, by its name. */
  steps: Record<string, 'passed' | 'failed' | 'skipped'>;
  passed: boolean;
  /** All that was printed, the annotations included. */
  output: string;
  summary: string;
  /** The files that would have been uploaded. */
  uploaded: string[];
}

export interface RunOptions {
  /** A clone of the app's repository: what actions/checkout of the app gives. */
  workspace: string;
  /** An empty folder for RUNNER_TEMP. */
  temp: string;
  /** What to set in the `env` of the workflow, as a developer does in the file. */
  set?: Record<string, string>;
  /** Run these steps alone. */
  only?: string[];
  say?: (line: string) => void;
}

/** Run the steps of the one job in their order. */
export async function runJob(workflow: Workflow, { workspace, temp, set = {}, only, say = () => undefined }: RunOptions): Promise<Ran> {
  for (const name of Object.keys(set)) if (!(name in workflow.env)) throw new Error(`The template has no setting ${name}.`);
  const [job, ...others] = Object.values(workflow.jobs);
  if (job === undefined || others.length > 0) throw new Error('This runner knows a template of one job.');
  const summary = `${temp}.summary`;
  writeFileSync(summary, '');
  const env: Record<string, string> = { ...workflow.env, ...set };
  const ran: Ran = { steps: {}, passed: true, output: '', summary: '', uploaded: [] };
  const fill = (text: string): string =>
    text.replace(/\$\{\{ *(.*?) *\}\}/g, (_, expression: string) => {
      if (expression === 'runner.temp') return temp;
      throw new Error(`The template has an expression that this runner does not know: ${expression}`);
    });
  const holds = (condition: string): boolean =>
    condition.split(' && ').every((part) => {
      if (part === 'failure()') return !ran.passed;
      const [, name, sign, value] = /^env\.(\w+) (==|!=) '([^']*)'$/.exec(part) ?? [];
      if (name === undefined || !(name in env)) throw new Error(`The template has a condition that this runner does not know: ${part}`);
      return (env[name] === value) === (sign === '==');
    });
  for (const step of job.steps) {
    for (const part of Object.keys(step)) if (!KNOWN.has(part)) throw new Error(`The step "${step.name}" has a part that this runner does not know: ${part}`);
    if (only && !only.includes(step.name)) continue;
    // Without failure() in its condition a step runs only while all has passed.
    if ((!ran.passed && !step.if?.includes('failure()')) || (step.if !== undefined && !holds(step.if))) {
      ran.steps[step.name] = 'skipped';
      say(`skipped  ${step.name}`);
      continue;
    }
    const began = Date.now();
    let passed = true;
    if (step.uses !== undefined) act(step, workspace, fill, ran);
    else {
      const own = Object.fromEntries(Object.entries({ ...env, ...step.env }).map(([name, value]) => [name, fill(value)]));
      // Nothing of this machine's settings but what a runner has too.
      const machine = { PATH: process.env['PATH'], HOME: process.env['HOME'], LANG: 'C.UTF-8', CI: 'true', GITHUB_ACTIONS: 'true', GITHUB_WORKSPACE: workspace, RUNNER_TEMP: temp, GITHUB_STEP_SUMMARY: summary };
      passed = await shell(step.run as string, workspace, { ...machine, ...own }, Number(step['timeout-minutes'] ?? job['timeout-minutes']) * 60_000, (text) => (ran.output += text));
    }
    ran.steps[step.name] = passed ? 'passed' : 'failed';
    ran.passed &&= passed;
    say(`${passed ? 'passed ' : 'FAILED '}  ${step.name}, ${Math.round((Date.now() - began) / 1_000)} s`);
  }
  ran.summary = readFileSync(summary, 'utf8');
  return ran;
}

/** What stands here for an action: this machine has the app and Node already, and an upload is a list of files. */
function act({ uses = '', with: given = {} }: Step, workspace: string, fill: (text: string) => string, ran: Ran): void {
  const action = uses.split('@')[0];
  if (action === 'actions/checkout') {
    if (Object.keys(given).join() !== 'persist-credentials' || !existsSync(join(workspace, '.git'))) throw new Error('This runner knows a checkout of the app alone.');
  } else if (action === 'actions/setup-node') {
    if (process.versions.node.split('.')[0] !== given['node-version']?.split('.')[0]) throw new Error(`The template wants Node ${given['node-version']}, and this is ${process.versions.node}.`);
  } else if (action === 'actions/upload-artifact') ran.uploaded = filesUnder(fill(given['path'] ?? ''));
  else throw new Error(`The template uses an action that this runner does not know: ${uses}`);
}

/** The files of a path in which `*` stands for a part of one name. As the action does it, a folder stands for all in it. */
function filesUnder(path: string): string[] {
  let found = [''];
  for (const part of path.split('/').filter(Boolean)) {
    const name = new RegExp(`^${part.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`);
    found = found.flatMap((folder) => (part.includes('*') ? readdirSync(folder || '/').filter((one) => name.test(one)) : [part]).map((one) => `${folder}/${one}`)).filter((one) => existsSync(one));
  }
  return found.flatMap((folder) => readdirSync(folder, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
}

/** Run a script as `shell: bash` does. One that is out of time is killed with all that it started. */
async function shell(script: string, cwd: string, env: Record<string, string | undefined>, limitMs: number, told: (text: string) => void): Promise<boolean> {
  const child = spawn('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', script], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.setEncoding('utf8').on('data', told);
  child.stderr.setEncoding('utf8').on('data', told);
  const timer = setTimeout(() => {
    told(`\nout of time after ${limitMs / 60_000} minutes\n`);
    process.kill(-(child.pid as number), 'SIGKILL');
  }, limitMs);
  const code = await new Promise<number | null>((done, fail) => child.on('close', done).on('error', fail));
  clearTimeout(timer);
  return code === 0;
}

/** Copy the template into an app, where GitHub looks for it. */
export function copyTemplate(template: string, app: string): void {
  mkdirSync(join(app, '.github/workflows'), { recursive: true });
  cpSync(template, join(app, '.github/workflows/app-tests.yml'));
}
