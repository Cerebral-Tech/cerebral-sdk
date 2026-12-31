/** What npm runs when it installs the package from git or links its folder. `install-check.ts` tries the real thing. */

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const FILES = ['index.js', 'index.cjs', 'index.d.ts', 'index.d.cts', 'devnet.js', 'devnet.cjs', 'devnet.d.ts', 'devnet.d.cts'];

describe('the prepare script', () => {
  let folder = '';
  const built = (): string[] => FILES.filter((file) => existsSync(join(folder, 'dist', file)));
  /** Put a builder in place that writes `files` and counts its runs. */
  const builder = (files: string[]): void => {
    const tool = join(folder, 'node_modules', 'tsup');
    mkdirSync(tool, { recursive: true });
    writeFileSync(join(tool, 'package.json'), '{"name":"tsup","type":"module","bin":{"tsup":"cli.js"}}');
    writeFileSync(join(tool, 'cli.js'), `import fs from 'node:fs';\nfs.appendFileSync('runs', 'x');\nfs.mkdirSync('dist', { recursive: true });\nfor (const file of ${JSON.stringify(files)}) fs.writeFileSync('dist/' + file, 'new');`);
  };
  const runs = (): number => (existsSync(join(folder, 'runs')) ? readFileSync(join(folder, 'runs'), 'utf8').length : 0);
  /** Run it as npm does, by the command in package.json and in the package's folder. */
  const prepare = (): { status: number | null; stderr: string } => {
    const { scripts } = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'));
    expect(scripts.prepare).toBe('node scripts/prepare.mjs');
    return spawnSync(process.execPath, ['scripts/prepare.mjs'], { cwd: folder, encoding: 'utf8' });
  };

  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'cerebral-prepare-test.'));
    mkdirSync(join(folder, 'scripts'));
    cpSync(join(root, 'package.json'), join(folder, 'package.json'));
    cpSync(join(root, 'scripts', 'prepare.mjs'), join(folder, 'scripts', 'prepare.mjs'));
  });
  afterEach(() => rmSync(folder, { recursive: true }));

  it('builds what the package exports where it is not there', () => {
    builder(FILES);
    expect(prepare().status).toBe(0);
    expect(built()).toEqual(FILES);
    expect(runs()).toBe(1);
  });

  it('leaves a build that is there as it is, since an app that links the folder may be reading it', () => {
    builder(FILES);
    mkdirSync(join(folder, 'dist'));
    for (const file of FILES) writeFileSync(join(folder, 'dist', file), 'old');
    expect(prepare().status).toBe(0);
    expect(runs()).toBe(0);
    expect(readFileSync(join(folder, 'dist', 'index.js'), 'utf8')).toBe('old');
  });

  it.each(FILES)('builds again where %s alone is missing', (missing) => {
    builder(FILES);
    mkdirSync(join(folder, 'dist'));
    for (const file of FILES) if (file !== missing) writeFileSync(join(folder, 'dist', file), 'old');
    expect(prepare().status).toBe(0);
    expect(built()).toEqual(FILES);
  });

  it('fails and says what to do where nothing can build', () => {
    const { status, stderr } = prepare();
    expect(status).toBe(1);
    expect(stderr).toMatch(/npm ci/);
  });

  it('fails where the build fails, whatever it wrote before', () => {
    builder(FILES);
    writeFileSync(join(folder, 'node_modules', 'tsup', 'cli.js'), `${readFileSync(join(folder, 'node_modules', 'tsup', 'cli.js'), 'utf8')}\nprocess.exit(3);`);
    expect(prepare().status).toBe(1);
  });

  it('fails where the build leaves a file out', () => {
    builder(FILES.slice(1));
    const { status, stderr } = prepare();
    expect(status).toBe(1);
    expect(stderr).toMatch(/index\.js/);
  });
});
