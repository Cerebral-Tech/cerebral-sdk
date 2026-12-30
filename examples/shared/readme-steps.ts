/**
 * Runs the commands of an example's README as a developer would, in one shell,
 * so that the README cannot say other than what works. A test calls `run` with
 * each heading and checks the chain in between.
 *
 * Under a heading, each ```bash block is run and must end well. A ```text block
 * after it is what the README says is printed: each of its lines must come, in
 * that order. A word in angle brackets, such as <block>, stands for any word.
 */

import { fail } from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Block {
  heading: string;
  code: string;
  printed: string[];
}

/** The commands of a README, with what it says that they print. */
export function blocksOf(readme: string): Block[] {
  const blocks: Block[] = [];
  let heading = '';
  for (const [, title, language, body = ''] of readme.matchAll(/^#+ (.+)$|^```(\w*)\n([^]*?)^```$/gm)) {
    if (title !== undefined) heading = title;
    else if (language === 'bash') blocks.push({ heading, code: body, printed: [] });
    else if (language === 'text') {
      const last = blocks.at(-1);
      if (last === undefined || last.heading !== heading || last.printed.length > 0) throw new Error(`Under "${heading}" is a text block that follows no command.`);
      last.printed = body.trimEnd().split('\n');
    }
  }
  return blocks;
}

/** The first line of `expected` that `output` does not have in its place, if any. */
export function missing(expected: string[], output: string): string | undefined {
  const lines = output.split('\n').map((line) => line.trimEnd());
  let at = 0;
  return expected.find((line) => {
    const pattern = new RegExp(`^${line.trimEnd().replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/<[^>]+>/g, '\\S+')}$`);
    const found = lines.findIndex((one, i) => i >= at && pattern.test(one));
    at = found + 1;
    return found < 0;
  });
}

/** The longest that one block may take. A devnet on a busy machine is slow. */
const LIMIT_MS = 20 * 60_000;

export class Readme {
  readonly #blocks: Block[];
  readonly #shell;
  #output = '';
  #told: () => void = () => undefined;

  /** @param env What the README tells the developer to set for the network and the data folder. */
  constructor(folder: string, env: Record<string, string>) {
    this.#blocks = blocksOf(readFileSync(join(folder, 'README.md'), 'utf8'));
    // A group of its own, so that a command that hangs can be ended with all that it started.
    this.#shell = spawn('bash', ['--noprofile', '--norc'], { cwd: folder, env: { ...process.env, ...env }, detached: true });
    for (const stream of [this.#shell.stdout, this.#shell.stderr]) {
      stream.setEncoding('utf8').on('data', (text: string) => {
        this.#output += text;
        this.#told();
      });
    }
    this.#shell.on('close', () => this.#told());
    this.#shell.stdin.on('error', () => undefined); // told by the shell's end
    this.#shell.stdin.write('set -euo pipefail\n');
  }

  /** Run every command under a heading and give what they printed. The headings are run in the README's order. */
  async run(heading: string): Promise<string> {
    if (this.#blocks[0]?.heading !== heading) fail(`the next commands of the README are under "${this.#blocks[0]?.heading}", not "${heading}"`);
    let all = '';
    while (this.#blocks[0]?.heading === heading) {
      const { code, printed } = this.#blocks.shift() as Block;
      const output = await this.#type(code);
      const line = missing(printed, output);
      if (line !== undefined) fail(`under "${heading}" the README says that this is printed:\n${line}\nand it was not:\n${output}`);
      all += output;
    }
    return all;
  }

  async #type(code: string): Promise<string> {
    const mark = `end of block ${Math.random()}`;
    this.#output = '';
    this.#shell.stdin.write(`{\n${code}\n} </dev/null\necho "${mark}"\n`);
    const end = Date.now() + LIMIT_MS;
    while (!this.#output.includes(mark)) {
      const over = this.#shell.exitCode !== null || this.#shell.signalCode !== null;
      if (over || Date.now() > end) fail(`${over ? 'a command failed' : 'no end in time'}:\n${code}\nIt printed:\n${this.#output}`);
      await new Promise<void>((done) => {
        const timer = setTimeout(done, 1_000);
        this.#told = () => (clearTimeout(timer), done());
      });
    }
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
