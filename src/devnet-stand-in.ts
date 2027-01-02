/**
 * A stand-in for cerebral-node's `scripts/devnet.sh`, for the unit tests of the
 * harness: CI has no node. It starts processes that only sleep, and prints and
 * fails in the words of the real one, which `scripts/harness-check.ts` runs.
 *
 * Not part of the published package.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** What every stand-in begins with. `run NAME PORT` starts a process that sleeps, and prints its line. */
const HEAD = `#!/usr/bin/env bash
set -euo pipefail
trap '' PIPE
[[ "$*" == up ]] || exit 2
[[ -z "$(ls -A "$DEVNET_DIR")" ]] || { echo "devnet: the folder is not empty" >&2; exit 1; }
mkdir "$DEVNET_DIR/logs"
run() {
  (trap '' HUP TERM INT; echo "$1 says hello"; exec sleep 600) >"$DEVNET_DIR/logs/$1.log" 2>&1 &
  until [[ -s "$DEVNET_DIR/logs/$1.log" ]]; do sleep 0.01; done
  printf '%-14s: pid %s, http://127.0.0.1:%s\\n' "$1" "$!" "$2"
}
fail() { echo "devnet: $*" >&2; exit 1; }
`;

/** A start that comes to its end, with a gateway at `gatewayPort`. */
export const comesUp = (gatewayPort: number | string = '$((DEVNET_PORT + 10))', chainId = 'ab'.repeat(32)): string => `
echo "devnet: starting" >&2
run validator-0 "$DEVNET_PORT"
run gateway "${gatewayPort}"
printf '%-14s: %s\\n' chain_id ${chainId}
echo "devnet: up" >&2
`;

/** A new folder that stands for a checkout of cerebral-node whose devnet script does `body`. */
export function checkoutOf(body: string): string {
  const checkout = mkdtempSync(join(tmpdir(), 'cerebral-stand-in.'));
  mkdirSync(join(checkout, 'scripts'));
  writeFileSync(join(checkout, 'scripts', 'devnet.sh'), HEAD + body);
  return checkout;
}

/** Whether a process runs. One that has ended and that nobody has collected does not. */
export function runs(pid: number): boolean {
  try {
    return !execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim().startsWith('Z');
  } catch {
    return false;
  }
}

/** The processes that run in the group of `pid`. */
export function groupOf(pid: number): number[] {
  const table = execFileSync('ps', ['-A', '-o', 'pid=', '-o', 'pgid=', '-o', 'stat='], { encoding: 'utf8' });
  const rows = table.trim().split('\n').map((row) => row.trim().split(/\s+/));
  const group = rows.find(([id]) => id === String(pid))?.[1];
  return rows.filter(([, of, stat]) => of === group && !stat?.startsWith('Z')).map(([id]) => Number(id));
}
