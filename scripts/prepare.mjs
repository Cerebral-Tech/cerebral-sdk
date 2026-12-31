/**
 * npm runs this as the package's `prepare` script: when an app installs the SDK
 * from git, which holds no build, when an app links this folder, and at
 * `npm ci` in it. It builds the package where a file that `exports` names is
 * missing, and else changes nothing: a linked folder may be in use.
 *
 * After a change of the source run `npm run build`, as this does not look at how
 * old the build is.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path) => JSON.parse(readFileSync(join(root, path), 'utf8'));
const filesOf = (entry) => (typeof entry === 'string' ? [entry] : Object.values(entry).flatMap(filesOf));
const missing = () => filesOf(read('package.json').exports).filter((file) => !existsSync(join(root, file)));

function build() {
  const tool = join('node_modules', 'tsup');
  if (!existsSync(join(root, tool, 'package.json'))) {
    return `@cerebral/sdk is not built, and what builds it is not installed. Run npm ci in that folder first: ${root}`;
  }
  const { bin } = read(join(tool, 'package.json'));
  const { status } = spawnSync(process.execPath, [join(root, tool, bin.tsup)], { cwd: root, stdio: 'inherit' });
  return status === 0 && missing().length === 0 ? undefined : `The build of @cerebral/sdk failed. Missing: ${missing().join(', ') || 'nothing'}`;
}

const problem = missing().length === 0 ? undefined : build();
if (problem !== undefined) {
  console.error(problem);
  process.exitCode = 1;
}
