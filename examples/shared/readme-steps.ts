/**
 * Runs the commands of an example's README as a developer would, in one shell,
 * so that the README cannot say other than what works. A test calls `run` with
 * each heading and checks the chain in between.
 *
 * A README has three kinds of block, and any other is refused:
 *
 * - `bash` is run. Each command must end well and write no error, also one in
 *   $(...) or in the background. After it comes a `text` block or the comment
 *   <!-- prints nothing -->.
 * - `text` is all that the commands before it print. A line of three points
 *   stands for any lines. <block>, <address> and <transaction> stand for one.
 * - `sh` is not run. The comment <!-- not run: why --> comes before it.
 *
 * It has no other comment, since one could hide commands from the reader.
 */

import { fail } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';

interface Block {
  heading: string;
  code: string;
  printed: string[];
}

const PLACEHOLDERS: Record<string, string> = { '<block>': '\\d+', '<address>': '0[01][0-9a-f]{64,66}', '<transaction>': '[0-9a-f]{64}' };

/** The commands of a README, with what it says that they print. */
export function blocksOf(readme: string): Block[] {
  const blocks: Block[] = [];
  let heading = '';
  let open: Block | undefined; // it has not been said what it prints
  let reason = false; // the comment before an sh block
  const lines = readme.split('\n');
  const refuse = (why: string): never => {
    throw new Error(`Under "${heading}" the README has ${why}.`);
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] as string;
    const [, title] = /^#+ (.+)$/.exec(line) ?? [];
    if (/^\s*(```|~~~)/.test(line)) {
      if (!/^```[^`]*$/.test(line)) refuse('a fence that is not three backticks at the start of a line');
      const end = lines.indexOf('```', i + 1);
      if (end < 0) refuse('a block that does not end');
      const language = line.slice(3);
      const body = lines.slice(i + 1, end);
      if (!['bash', 'text', 'sh'].includes(language)) refuse(`a block marked "${language}", which is none of bash, text and sh`);
      if (language === 'bash' && body.some((one) => one.includes('&&'))) refuse('a && in a bash block, behind which a failure is lost: give each command its own line');
      if (language === 'text') {
        if (open === undefined) refuse('a text block that follows no command');
        for (const placeholder of body.join('\n').match(/<[^>]*>/g) ?? []) if (!Object.hasOwn(PLACEHOLDERS, placeholder)) refuse(`the unknown placeholder ${placeholder}`);
        (open as Block).printed = body;
        open = undefined;
      } else {
        if (open !== undefined) refuse('a bash block that does not say what it prints');
        if (language === 'bash') blocks.push((open = { heading, code: body.join('\n'), printed: [] }));
        else if (!reason) refuse('an sh block that does not say why it is not run');
      }
      reason = false;
      i = end;
    } else if (line === '<!-- prints nothing -->') {
      if (open === undefined) refuse('a comment on output that follows no command');
      open = undefined;
    } else if (line.includes('<!--') && !/^<!-- not run: .+ -->$/.test(line)) {
      refuse('a comment that is none of the two known ones, and could hide a block');
    } else if (title !== undefined) {
      if (open !== undefined) refuse('a bash block that does not say what it prints');
      heading = title;
    } else if (line.trim() !== '') {
      reason = /^<!-- not run: .+ -->$/.test(line);
    }
  }
  if (open !== undefined) refuse('a bash block that does not say what it prints');
  return blocks;
}

/** Where `output` leaves what the README expects: the line that is not there, or that the end was expected. */
export function difference(expected: string[], output: string): string | undefined {
  const lines = output.split('\n').map((line) => line.trimEnd());
  if (lines.at(-1) === '') lines.pop();
  let at = 0;
  let gap = false;
  for (const line of expected) {
    if (line === '...') {
      gap = true;
      continue;
    }
    const pattern = new RegExp(`^${line.trimEnd().split(/(<[^>]+>)/).map((part) => PLACEHOLDERS[part] ?? part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('')}$`);
    const found = lines.findIndex((one, i) => i >= at && pattern.test(one));
    if (found < 0 || (!gap && found > at)) return line;
    at = found + 1;
    gap = false;
  }
  return gap || at === lines.length ? undefined : `the end, and not "${lines[at]}"`;
}

/** How long a reader takes before each block, in seconds: README_PAUSE of the environment. */
const PAUSE_MS = Number(process.env['README_PAUSE'] ?? 0) * 1_000;

/** The longest that one block may take. A devnet on a busy machine is slow. */
const LIMIT_MS = 20 * 60_000;

export class Readme {
  readonly #blocks: Block[];
  readonly #shell;
  #output = '';
  #errors = '';
  #told: () => void = () => undefined;

  /** @param env What the README tells the developer to set for the network and the data folder. */
  constructor(folder: string, env: Record<string, string>) {
    this.#blocks = blocksOf(readFileSync(join(folder, 'README.md'), 'utf8'));
    // A group of its own, so that a command that hangs can be ended with all that it started.
    this.#shell = spawn('bash', ['--noprofile', '--norc'], { cwd: folder, env: { ...process.env, ...env }, detached: true });
    this.#shell.stdout.setEncoding('utf8').on('data', (text: string) => {
      this.#output += text;
      this.#told();
    });
    this.#shell.stderr.setEncoding('utf8').on('data', (text: string) => (this.#errors += text));
    this.#shell.on('close', () => this.#told());
    this.#shell.stdin.on('error', () => undefined); // told by the shell's end
    // The trap also hears of a command that fails in $(...), whose status the shell drops.
    this.#shell.stdin.write(`set -Eeuo pipefail\ntrap 'echo "failed: $BASH_COMMAND" >&2' ERR\n`);
  }

  /** Run every command under a heading and give what they printed. The headings are run in the README's order. */
  async run(heading: string): Promise<string> {
    if (this.#blocks[0]?.heading !== heading) fail(`the next commands of the README are under "${this.#blocks[0]?.heading}", not "${heading}"`);
    let all = '';
    while (this.#blocks[0]?.heading === heading) {
      const { code, printed } = this.#blocks.shift() as Block;
      await pause(PAUSE_MS);
      const output = await this.#type(code);
      const line = difference(printed, output);
      if (line !== undefined) fail(`under "${heading}" the README says that this is printed:\n${line}\nand it was not:\n${output}`);
      all += output;
    }
    return all;
  }

  async #type(code: string): Promise<string> {
    const mark = `end of block ${Math.random()}`;
    this.#output = this.#errors = '';
    // What still runs in the background must end well too.
    this.#shell.stdin.write(`{\n${code}\n} </dev/null\nfor job in $(jobs -p); do wait "$job"; done\necho "${mark}" >&2\necho "${mark}"\n`);
    const end = Date.now() + LIMIT_MS;
    while (!this.#output.includes(mark) || !this.#errors.includes(mark)) {
      const over = this.#shell.exitCode !== null || this.#shell.signalCode !== null;
      if (over || Date.now() > end) fail(`${over ? 'a command failed' : 'no end in time'}:\n${code}\nIt printed:\n${this.#output}\n${this.#errors}`);
      await new Promise<void>((done) => {
        const timer = setTimeout(done, 200);
        this.#told = () => (clearTimeout(timer), done());
      });
    }
    const errors = this.#errors.slice(0, this.#errors.indexOf(mark));
    if (errors !== '') fail(`a command wrote an error:\n${errors}\nin:\n${code}`);
    return this.#output.slice(0, this.#output.indexOf(mark));
  }

  /** That every command of the README was run. */
  finish(): void {
    if (this.#blocks.length > 0) fail(`not run: ${this.#blocks.map(({ heading }) => heading).join(', ')}`);
  }

  /** End the shell and what it started. */
  async close(): Promise<void> {
    if (this.#shell.exitCode !== null || this.#shell.signalCode !== null || this.#shell.pid === undefined) return;
    const closed = once(this.#shell, 'close');
    process.kill(-this.#shell.pid, 'SIGKILL');
    await closed;
  }
}
