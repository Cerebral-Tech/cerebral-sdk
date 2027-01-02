import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { Readme, blocksOf, difference } from './readme-steps.ts';

let folder: string;
beforeEach(() => void (folder = mkdtempSync(join(tmpdir(), 'cerebral-readme-steps.'))));
afterEach(() => rmSync(folder, { recursive: true }));

const block = (language: string, code: string): string => `\`\`\`${language}\n${code}\n\`\`\`\n`;
const silent = '<!-- prints nothing -->\n';
const ID = 'ab'.repeat(32);

/** Run what stands under "One" in a README of that text. */
async function runOne(text: string): Promise<string> {
  writeFileSync(join(folder, 'README.md'), `# One\n${text}`);
  const readme = new Readme(folder, { GREETING: 'hello' });
  try {
    const printed = await readme.run('One');
    readme.finish();
    return printed;
  } finally {
    await readme.close();
  }
}

test('reads the commands under each heading with what they print', () => {
  const text = `# One\n${block('bash', 'a\n# no heading\nb')}\n${block('text', 'x')}<!-- not run: it starts the test -->\n\n${block('sh', 'z')}## Two\n${block('bash', 'c')}\n${silent}`;
  expect(blocksOf(text)).toEqual([{ heading: 'One', code: 'a\n# no heading\nb', printed: ['x'] }, { heading: 'Two', code: 'c', printed: [] }]);
});

test.each([
  ['a block marked shell', block('bash', 'true') + silent + block('shell', 'nosuch'), 'a block marked "shell"'],
  ['a block marked console', block('console', '$ nosuch'), 'a block marked "console"'],
  ['a block with more than its language', block('bash title="x"', 'nosuch'), 'a block marked "bash title="x""'],
  ['a block with no language', block('bash', 'echo one') + block('', 'two'), 'a block marked ""'],
  ['output marked txt', block('bash', 'echo one') + block('txt', 'two'), 'a block marked "txt"'],
  ['a tilde fence', `~~~bash\nnosuch\n~~~\n`, 'a fence that is not three backticks'],
  ['an indented fence', '  ```bash\n  nosuch\n  ```\n', 'a fence that is not three backticks'],
  ['a fence that never ends', '```bash\nnosuch\n', 'does not end'],
  ['commands with no word on what they print', block('bash', 'echo garbage'), 'does not say what it prints'],
  ['commands under commands', block('bash', 'true') + block('bash', 'true') + silent, 'does not say what it prints'],
  ['an sh block with no reason', block('sh', 'nosuch'), 'does not say why it is not run'],
  ['output that follows no command', block('text', 'x'), 'follows no command'],
  ['two outputs', block('bash', 'echo one') + block('text', 'one') + block('text', 'two'), 'follows no command'],
  ['commands within a comment', `<!--\n${block('bash', 'echo hidden')}${block('text', 'hidden')}-->\n`, 'could hide a block'],
  ['a failure that && hides', block('bash', 'false && echo x'), 'a && in a bash block'],
  ['a placeholder that nothing defines', block('bash', 'echo one') + block('text', '<any>'), 'unknown placeholder <any>'],
])('refuses %s', (_, text, why) => {
  expect(() => blocksOf(`# One\n${text}`)).toThrow(why);
});

test('holds all that is printed to the README, but for what stands as three points', () => {
  const output = `ada: paid in block 17 by ${ID}\nmore\nbob (2.0)\n`;
  expect(difference(['ada: paid in block <block> by <transaction>', 'more', 'bob (2.0)'], output)).toBeUndefined();
  expect(difference(['...', 'bob (2.0)'], output)).toBeUndefined();
  expect(difference(['ada: paid in block <block> by <transaction>', '...'], output)).toBeUndefined();
  expect(difference(['ada: paid in block <block> by <transaction>', 'bob (2.0)'], output)).toBe('bob (2.0)');
  expect(difference(['...', 'more'], output)).toBe('the end, and not "bob (2.0)"');
  expect(difference(['...', 'bob (2x0)'], output)).toBe('bob (2x0)');
  expect(difference(['paid in block <block>'], 'paid in block undefined\n')).toBe('paid in block <block>');
  expect(difference([], 'x\n')).toBe('the end, and not "x"');
});

test('runs the commands in one shell and wants all of them run', async () => {
  writeFileSync(join(folder, 'README.md'), `# One\n${block('bash', 'WORD=$GREETING')}${silent}# Two\n${block('bash', 'echo "$WORD you"')}${block('text', 'hello you')}`);
  const readme = new Readme(folder, { GREETING: 'hello' });
  try {
    await expect(readme.run('Two')).rejects.toThrow('are under "One", not "Two"');
    await readme.run('One');
    expect(() => readme.finish()).toThrow('not run: Two');
    expect(await readme.run('Two')).toBe('hello you\n');
    readme.finish();
  } finally {
    await readme.close();
  }
});

test.each([
  ['a command that fails', 'false\necho one'],
  ['one that is not there', 'nosuch\necho one'],
  ['one within an argument', 'echo one $(nosuch)'],
  ['one within an argument that says nothing', 'echo one $(false)'],
  ['one within an assignment', 'X=$(false)\necho one'],
  ['one within an export', 'export X=$(false)\necho one'],
  ['one in the background', 'false &\necho one'],
  ['one in the background that is not there', 'nosuch &\necho one'],
  ['a variable that is not set', 'echo one "$NOPE"'],
  ['an early end', 'echo one\nexit 0'],
  ['a warning', 'echo one\necho careful >&2'],
])('fails for %s', async (_, code) => {
  await expect(runOne(block('bash', code) + block('text', 'one'))).rejects.toThrow(/failed|wrote an error/);
});

test('fails for other output, and passes a failure that the README provides for', async () => {
  await expect(runOne(block('bash', 'echo 1') + block('text', '2'))).rejects.toThrow('this is printed:\n2');
  await expect(runOne(block('bash', 'echo 1') + silent)).rejects.toThrow('the end, and not "1"');
  expect(await runOne(block('bash', 'false || true\nsleep 60 &\nkill -9 $!\nwait $! 2>/dev/null || true\necho one') + block('text', 'one'))).toBe('one\n');
});
