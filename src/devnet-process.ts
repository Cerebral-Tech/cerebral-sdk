/**
 * The processes of a devnet that a test starts: its ports, its folder, its
 * start and its end. `devnet.ts` puts a client and accounts on top.
 *
 * Three rules hold here.
 *
 * - **Only what was started is stopped.** cerebral-node's `scripts/devnet.sh up`
 *   runs in a process group of its own, and the whole group is stopped by its
 *   number. The group's first process stays until the end, so the number cannot
 *   pass to processes of somebody else. No process is looked for by its name.
 * - **There is one way to end.** A guard, a small bash process in a session of
 *   its own, holds the reading end of a pipe from this process. When the pipe
 *   closes it stops the group and deletes the folder. `stop` closes the pipe, and
 *   so does the system when this process ends, by a signal or by SIGKILL too.
 *   This process therefore needs no signal handler, which would get in the way
 *   of a test runner's own.
 * - **A block of ports has one devnet.** A listener on the block's last port,
 *   which the devnet does not use, claims it for as long as this process runs.
 *
 * The tests run this file as it is, so it imports nothing but Node's modules.
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';

/** What a {@link DevnetError} is about. */
export type DevnetErrorCode =
  /** There is no `devnet.sh` where the options or the environment point, or they point nowhere. */
  | 'no_checkout'
  /** One of the node's programs is not in the folder that `bin` names. */
  | 'no_program'
  /** A port that the devnet needs is taken. */
  | 'port_in_use'
  /** It did not take payments within `waitSeconds`. */
  | 'start_timeout'
  /** The start failed in another way. The message has the end of its log. */
  | 'start_failed'
  /** Processes of it may still run. The message says how to end them. */
  | 'stop_failed'
  /** All its processes have ended, and its folder could not be deleted. */
  | 'folder_left'
  /** The `signal` of the options ended the start. */
  | 'aborted'
  /** An option has a value that it cannot have. */
  | 'bad_option'
  /** This is Windows, or a machine without bash. */
  | 'unsupported_platform';

/** A devnet that did not start or did not stop. Branch on `code`. The message has the end of the devnet's log where there is one. */
export class DevnetError extends Error {
  override readonly name = 'DevnetError';
  readonly code: DevnetErrorCode;

  constructor(code: DevnetErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.code = code;
  }
}

/** Where the devnet comes from and how it is started. */
export interface DevnetOptions {
  /** A checkout of cerebral-node, whose `scripts/devnet.sh` is run. `CEREBRAL_NODE_CHECKOUT` in the environment when not set. */
  checkout?: string;
  /**
   * A folder with the node's programs, already built. `DEVNET_BIN` in the
   * environment when not set. Without it the script builds them with cargo,
   * which takes minutes the first time. Without a checkout, `devnet.sh` is taken
   * from this folder too.
   */
  bin?: string;
  /** The first of the devnet's 80 ports. When not set, a free block from 27080 up is taken, which is what tests that run at the same time need. */
  port?: number;
  /** How long the programs may take until the devnet takes payments, in seconds, the build not counted. `DEVNET_WAIT` in the environment when not set, and else 90. */
  waitSeconds?: number;
  /** Enable identity attestations in its genesis file. */
  identity?: boolean;
  /** Leave the devnet's folder, with its logs, when it stops. */
  keepFolder?: boolean;
  /** Ends a start that is under way, which then fails as `aborted`. */
  signal?: AbortSignal;
}

/** One program of a devnet. */
export interface DevnetProcess {
  /** For example `validator-0`, `follower` or `gateway`. */
  readonly name: string;
  readonly pid: number;
  readonly url: string;
}

/** A devnet whose programs run. */
export interface RunningDevnet {
  /** The gateway's address, which an app uses. */
  readonly gatewayUrl: string;
  /** The identifier of its chain, which is new at each start. */
  readonly chainId: string;
  /** Its folder, with `genesis.bin` and `logs`. */
  readonly folder: string;
  readonly processes: readonly DevnetProcess[];
  /** The number of the process group that all of them are in. */
  readonly group: number;
  /** The pid of the process that stops the devnet when this one ends. */
  readonly guard: number;
  /** The last `lines` lines of each program's log, 20 when not set. Empty once the folder is deleted. */
  logs(lines?: number): string;
  /** Stop it. Resolves once no process of it is left and its folder is deleted. To call it again is no fault. */
  stop(): Promise<void>;
}

/**
 * The guard. Its arguments are the script, the folder and `keep` or nothing. It
 * tells the group's number, then the script's own words, and how that ended.
 * SIGKILL is right for a devnet that is deleted, and the only signal that no
 * program can put off. `set -m` gives the script a group of its own.
 * It runs under bash 3.2, which macOS has.
 *
 * The traps stand before the group starts, since the test process may be gone by
 * then: a signal, or the first word to nobody, must not end the guard alone. Each
 * trap runs a command and is not '', which the script and the node's programs
 * would inherit. So they find every signal as it was. It ends with 1 when
 * processes are left and with `FOLDER_LEFT` when the folder is.
 */
const FOLDER_LEFT = 4;
const GUARD = `
runs() {
  kill -0 -- "-$group" || return 1
  local of stat table=""
  while read -r of stat; do
    table=1
    [[ "$of" != "$group" || "$stat" == Z* ]] || return 0
  done < <(ps -A -o pgid= -o stat=)
  [[ -z "$table" ]]
}
finish() {
  trap '' INT TERM HUP
  trap - EXIT
  group="\${group:-\${!:-}}" # a signal can come before the next line has named it
  if [[ -n "$group" ]]; then
    local i
    for ((i = 0; i < 100; i++)); do
      kill -KILL -- "-$group"
      runs || break
      sleep 0.1
    done
    ! runs || exit 1
  fi
  [[ "$3" == keep ]] || rm -rf -- "$2" || exit ${FOLDER_LEFT}
  exit 0
}
group=""
trap 'finish "$@"' EXIT
trap 'exit 0' INT TERM HUP
trap : PIPE

set -m
{
  trap : PIPE
  bash "$1" up </dev/null 2>&1
  echo "harness: ended $?"
  exec tail -f /dev/null </dev/null >/dev/null 2>&1
} &
group=$!
set +m
echo "harness: group $group"
exec >/dev/null 2>&1
while read -r _; do :; done
`;

/** The ports that a new devnet listens on, after its first: the validators and the follower, the gateway, the faucet, and five between the nodes. */
const USED = [0, 1, 2, 3, 4, 10, 11, 20, 21, 22, 23, 24];
const BLOCK = 80;
const CLAIM = BLOCK - 1;
/** The blocks from here end below 32768, where Linux begins to give ports to anyone. */
const FIRST_PORT = 27_080;
const BLOCKS = 71;

/** Listen on a port of this machine, or give nothing when it is taken. */
async function listen(port: number): Promise<Server | undefined> {
  const server = createServer((socket) => socket.destroy());
  server.listen({ port, host: '127.0.0.1', exclusive: true });
  try {
    await once(server, 'listening');
    return server;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') return undefined;
    throw error;
  }
}

/** Claim the block at `first`. Gives the claim, or the port that is taken. */
async function claim(first: number): Promise<Server | number> {
  const held = await listen(first + CLAIM);
  if (held === undefined) return first + CLAIM;
  for (const offset of USED) {
    const probe = await listen(first + offset);
    if (probe === undefined) {
      held.close();
      return first + offset;
    }
    probe.close();
    await once(probe, 'close');
  }
  held.unref();
  return held;
}

/** A block of ports that nobody uses: the one asked for, or any. */
async function claimPorts(asked: number | undefined): Promise<{ port: number; held: Server }> {
  if (asked !== undefined) {
    const held = await claim(asked);
    if (typeof held !== 'number') return { port: asked, held };
    throw new DevnetError(
      'port_in_use',
      `Port ${held} is taken, by another devnet or another program. A devnet at port ${asked} needs ports of the 80 from there. Leave port out to have a free block chosen.`,
    );
  }
  const from = Math.floor(Math.random() * BLOCKS);
  for (let i = 0; i < BLOCKS; i += 1) {
    const port = FIRST_PORT + BLOCK * ((from + i) % BLOCKS);
    const held = await claim(port);
    if (typeof held !== 'number') return { port, held };
  }
  throw new DevnetError('port_in_use', `No block of 80 free ports is left between ${FIRST_PORT} and ${FIRST_PORT + BLOCK * BLOCKS - 1}. Stop a devnet, or pass port.`);
}

/** The devnet script that the options or the environment point to. */
function scriptOf(checkout: string | undefined, bin: string | undefined): string {
  const from = checkout !== undefined ? join(checkout, 'scripts') : bin;
  if (from === undefined) {
    throw new DevnetError(
      'no_checkout',
      'A devnet needs cerebral-node: pass checkout, or set CEREBRAL_NODE_CHECKOUT. A folder with its built programs and its devnet.sh does as well: pass bin, or set DEVNET_BIN.',
    );
  }
  const script = join(from, 'devnet.sh');
  if (!existsSync(script)) {
    throw new DevnetError('no_checkout', `There is no ${script}. ${checkout !== undefined ? 'checkout names a checkout of cerebral-node.' : 'Without a checkout, bin holds devnet.sh beside the programs.'}`);
  }
  return script;
}

/** The last lines of a text. */
const lastLines = (text: string, lines: number): string => text.trimEnd().split('\n').slice(-lines).join('\n');

/** The last lines of each log in the devnet's folder. */
function logsOf(folder: string, lines: number): string {
  const logs = join(folder, 'logs');
  if (!existsSync(logs)) return '';
  return readdirSync(logs)
    .sort()
    .flatMap((file) => lastLines(readFileSync(join(logs, file), 'utf8'), lines).split('\n').map((line) => `${file.replace(/\.log$/, '')}: ${line}`))
    .join('\n');
}

/** What the script says of a failure that has a code of its own. */
const FAILURES: Array<[RegExp, DevnetErrorCode, string]> = [
  [/^devnet: port \d+ is taken/m, 'port_in_use', 'A port of the devnet is taken.'],
  [/^devnet: there is no program /m, 'no_program', 'A program of the devnet is not there.'],
  [/^devnet: after \d+ s it is not ready/m, 'start_timeout', 'The devnet did not take payments in time. waitSeconds gives it longer.'],
];

/** Stop a devnet because of `error`, and throw that. When the stop fails as well, both are told in one `AggregateError`. */
export async function stopFor(error: unknown, stop: () => Promise<void>): Promise<never> {
  try {
    await stop();
  } catch (left) {
    throw new AggregateError([error, left], `${error instanceof Error ? error.message : String(error)}\nThe devnet did not stop either. ${(left as Error).message}`);
  }
  throw error;
}

/**
 * Start a devnet and wait until it takes payments. A start that fails stops
 * what it started before it throws.
 *
 * @throws {DevnetError}
 * @throws {AggregateError} when the start fails and what it started does not stop: the `DevnetError` of each, the start's first.
 */
export async function launch(options: DevnetOptions = {}): Promise<RunningDevnet> {
  const { port: asked, identity = false, keepFolder = false, signal } = options;
  const { env } = process;
  const given = (path: string | undefined): string | undefined => (path ? resolve(path) : undefined);
  const checkout = given(options.checkout ?? env['CEREBRAL_NODE_CHECKOUT']);
  const bin = given(options.bin ?? env['DEVNET_BIN']);
  const waitSeconds = options.waitSeconds ?? (env['DEVNET_WAIT'] ? Number(env['DEVNET_WAIT']) : undefined);
  if (asked !== undefined && !(Number.isInteger(asked) && asked >= 1024 && asked <= 65_456)) {
    throw new DevnetError('bad_option', `port is the first of 80 ports, 1024 to 65456, not ${asked}.`);
  }
  if (waitSeconds !== undefined && !(Number.isInteger(waitSeconds) && waitSeconds > 0 && waitSeconds < 100_000)) {
    const [name, value] = options.waitSeconds === undefined ? ['DEVNET_WAIT', env['DEVNET_WAIT']] : ['waitSeconds', waitSeconds];
    throw new DevnetError('bad_option', `${name} is a whole number of seconds, 1 to 99999, not ${value}.`);
  }
  if (process.platform === 'win32') {
    throw new DevnetError('unsupported_platform', 'A devnet runs on Linux and macOS.');
  }
  const script = scriptOf(checkout, bin);
  const calledOff = (): DevnetError => new DevnetError('aborted', 'The start of the devnet was called off.', { cause: signal?.reason });
  if (signal?.aborted) throw calledOff();

  const { port, held } = await claimPorts(asked);
  let folder: string;
  try {
    // It may have been called off since. From here to the listener below nothing else runs.
    if (signal?.aborted) throw calledOff();
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'cerebral-harness.')));
  } catch (error) {
    held.close();
    if (error instanceof DevnetError) throw error;
    throw new DevnetError('start_failed', `The devnet has no folder: none can be made in ${tmpdir()}, which TMPDIR names. ${(error as Error).message}`, { cause: error });
  }
  const guard = spawn('bash', ['-c', GUARD, 'cerebral-devnet-guard', script, folder, keepFolder ? 'keep' : ''], {
    detached: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      ...env,
      DEVNET_DIR: folder,
      DEVNET_PORT: String(port),
      DEVNET_BIN: bin ?? '',
      DEVNET_IDENTITY: identity ? '1' : '0',
      DEVNET_WAIT: waitSeconds === undefined ? '' : String(waitSeconds),
    },
  });
  const ended = new Promise<{ code: number | null; error?: Error }>((done) => {
    guard.once('exit', (code) => done({ code }));
    guard.once('error', (error) => done({ code: null, error }));
  });
  guard.stdin.on('error', () => {}); // it was killed, which `ended` tells

  let output = '';
  let group = 0;
  /** The script's exit status, or nothing when the guard ended before it. */
  const status = new Promise<number | undefined>((done) => {
    guard.stdout.setEncoding('utf8').on('data', (text: string) => {
      output += text;
      group ||= Number(/^harness: group (\d+)$/m.exec(output)?.[1] ?? 0);
      const code = /^harness: ended (\d+)$/m.exec(output)?.[1];
      if (code !== undefined) done(Number(code));
      output = output.slice(-65_536);
    });
    void ended.then(() => done(undefined));
  });

  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> =>
    (stopping ??= (async () => {
      guard.ref();
      guard.stdin.end();
      const { code } = await ended;
      held.close();
      if (code === FOLDER_LEFT) {
        throw new DevnetError('folder_left', `The devnet has stopped, and no process of it is left. Its folder ${folder} could not be deleted. Delete it by hand.`);
      }
      if (code !== 0 && group === 0) {
        throw new DevnetError(
          'stop_failed',
          `The guard of the devnet ${code === null ? 'was killed' : `ended with ${code}`} before it told what it started. Most likely nothing runs. ` +
            `"ps -A -ww -o pid= -o args= | grep '[c]${basename(folder).slice(1)}'" shows what does. End that, then delete ${folder}.`,
        );
      }
      if (code !== 0) {
        throw new DevnetError(
          'stop_failed',
          `Processes of the devnet in ${folder} may still run. They are the process group ${group}: ` +
            `"ps -A -ww -o pgid= -o pid= -o args= | grep '^ *${group} '" shows them, and "kill -KILL -- -${group}" ends them. Then delete the folder.`,
        );
      }
    })());

  let onAbort = (): void => {};
  try {
    const abort = new Promise<never>((_, reject) => {
      onAbort = () => reject(calledOff());
      signal?.addEventListener('abort', onAbort);
    });
    const code = await Promise.race([status, abort]);
    const words = output.replace(/^harness: .*\n/gm, '');
    if (code === undefined) {
      const { error } = await ended;
      if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
        throw new DevnetError('unsupported_platform', 'A devnet needs bash, which is not on the PATH.', { cause: error });
      }
      throw new DevnetError('start_failed', `The process that guards the devnet ended.\n${lastLines(words, 40)}`, { cause: error });
    }
    if (code !== 0) {
      const [, failure, about] = FAILURES.find(([said]) => said.test(words)) ?? [undefined, 'start_failed' as const, 'The devnet did not start.'];
      const logs = failure === 'start_timeout' ? `\n${logsOf(folder, 5)}` : '';
      throw new DevnetError(failure, `${about}\n${lastLines(words, 40)}${logs}`);
    }
    const processes = [...words.matchAll(/^(\S+) *: pid (\d+), (http:\/\/\S+)$/gm)].map(([, name = '', pid, url = '']) => ({ name, pid: Number(pid), url }));
    const gatewayUrl = processes.find(({ name }) => name === 'gateway')?.url;
    const chainId = /^chain_id *: ([0-9a-f]{64})$/m.exec(words)?.[1];
    if (gatewayUrl === undefined || chainId === undefined) {
      throw new DevnetError('start_failed', `The devnet did not name its gateway and its chain.\n${lastLines(words, 40)}`);
    }
    // From here on nothing of it keeps this process from ending.
    guard.unref();
    (guard.stdin as Socket).unref();
    (guard.stdout as Socket).unref();
    return { gatewayUrl, chainId, folder, processes, group, guard: guard.pid as number, logs: (lines = 20) => logsOf(folder, lines), stop };
  } catch (error) {
    if (guard.pid !== undefined) return await stopFor(error, stop);
    held.close();
    rmdirSync(folder);
    throw error;
  } finally {
    signal?.removeEventListener('abort', onAbort);
  }
}
