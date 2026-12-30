import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { Readme, blocksOf, missing } from './readme-steps.ts';

let folder: string;
beforeEach(() => void (folder = mkdtempSync(join(tmpdir(), 'cerebral-readme-steps.'))));
afterEach(() => rmSync(folder, { recursive: true }));

/** Run `steps` with a README of that text. */
async function withReadme(text: string, steps: (readme: Readme) => Promise<void>): Promise<void> {
  writeFileSync(join(folder, 'README.md'), text.replaceAll("'''", '```'));
  const readme = new Readme(folder, { GREETING: 'hello' });
  try {
    await steps(readme);
  } finally {
    await readme.close();
  }
}

test('reads the commands under each heading with what they print, and passes over other blocks', () => {
  const text = "# One\n'''bash\na\nb\n'''\n'''text\nx\n'''\n'''sh\nnot run\n'''\n## Two\n'''bash\nc\n'''\n".replaceAll("'''", '```');
  expect(blocksOf(text)).toEqual([{ heading: 'One', code: 'a\nb\n', printed: ['x'] }, { heading: 'Two', code: 'c\n', printed: [] }]);
  expect(() => blocksOf('# One\n```text\nx\n```\n')).toThrow('follows no command');
});

test('holds what is printed to the README, line by line and in order', () => {
  const output = 'ada: paid in block 17 by ab12\nmore\nbob (2.0)\n';
  expect(missing(['ada: paid in block <block> by <id>', 'bob (2.0)'], output)).toBeUndefined();
  expect(missing(['bob (2.0)', 'more'], output)).toBe('more');
  expect(missing(['bob (2x0)'], output)).toBe('bob (2x0)');
  expect(missing(['paid in block <block>'], output)).toBe('paid in block <block>');
});

test('runs the commands in one shell and wants all of them run', async () => {
  await withReadme("# One\n'''bash\nWORD=$GREETING\n'''\n# Two\n'''bash\necho \"$WORD you\"\n'''\n'''text\nhello <who>\n'''\n", async (readme) => {
    await expect(readme.run('Two')).rejects.toThrow('are under "One", not "Two"');
    await readme.run('One');
    expect(() => readme.finish()).toThrow('not run: Two');
    expect(await readme.run('Two')).toBe('hello you\n');
    readme.finish();
  });
});

test('fails when a command fails, or prints something else', async () => {
  await withReadme("# One\n'''bash\nfalse\necho on\n'''\n", (readme) => expect(readme.run('One')).rejects.toThrow('a command failed'));
  await withReadme("# One\n'''bash\nX=$(false)\necho on\n'''\n", (readme) => expect(readme.run('One')).rejects.toThrow('a command failed'));
  await withReadme("# One\n'''bash\necho 1\n'''\n'''text\n2\n'''\n", (readme) => expect(readme.run('One')).rejects.toThrow('this is printed:\n2'));
});
