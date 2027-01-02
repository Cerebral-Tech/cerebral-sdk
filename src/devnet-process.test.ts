import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { launch, type DevnetError, type RunningDevnet } from './devnet-process.js';
import { checkoutOf, comesUp, groupOf, runs } from './devnet-stand-in.js';

const started: RunningDevnet[] = [];
const strangers: ChildProcess[] = [];
const servers: Server[] = [];
const checkouts: string[] = [];
let temp = '';

const checkout = (body: string): string => {
  const made = checkoutOf(body);
  checkouts.push(made);
  return made;
};
const start = async (body: string, options: Parameters<typeof launch>[0] = {}): Promise<RunningDevnet> => {
  const devnet = await launch({ checkout: checkout(body), ...options });
  started.push(devnet);
  return devnet;
};
const failure = async (work: Promise<unknown>): Promise<DevnetError> =>
  work.then(
    () => { throw new Error('it did not fail'); },
    (error: DevnetError) => error,
  );
/** The devnet folders that are left. */
const folders = (): string[] => readdirSync(temp).filter((name) => name.startsWith('cerebral-harness.'));
const pidsOf = (devnet: RunningDevnet): number[] => devnet.processes.map(({ pid }) => pid);
const until = async (what: string, holds: () => boolean): Promise<void> => {
  for (const end = Date.now() + 10_000; !holds(); await new Promise((done) => setTimeout(done, 50))) {
    if (Date.now() > end) throw new Error(`${what}: not in 10 seconds`);
  }
};
/** Put a program in front of those on the PATH. */
const program = (name: string, text: string): void => {
  const folder = mkdtempSync(join(temp, 'path.'));
  writeFileSync(join(folder, name), text, { mode: 0o755 });
  vi.stubEnv('PATH', `${folder}:${process.env['PATH']}`);
};
const listenOn = async (port: number): Promise<void> => {
  const server = createServer().listen(port, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
};

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'cerebral-unit-test.'));
  vi.stubEnv('TMPDIR', temp);
  for (const name of ['CEREBRAL_NODE_CHECKOUT', 'DEVNET_BIN', 'DEVNET_WAIT', 'DEVNET_DIR', 'DEVNET_PORT', 'DEVNET_IDENTITY']) vi.stubEnv(name, '');
});
afterEach(async () => {
  await Promise.allSettled(started.splice(0).map((devnet) => devnet.stop()));
  for (const stranger of strangers.splice(0)) stranger.kill('SIGKILL');
  for (const server of servers.splice(0)) server.close();
  vi.unstubAllEnvs();
  for (const folder of [temp, ...checkouts.splice(0)]) rmSync(folder, { recursive: true, force: true });
});

describe('a devnet that comes up', () => {
  it('gives its processes and its gateway, and none is left once it is stopped', async () => {
    const devnet = await start(comesUp());
    expect(devnet.processes.map(({ name }) => name)).toEqual(['validator-0', 'gateway']);
    expect(devnet.gatewayUrl).toBe(devnet.processes[1]?.url);
    const all = groupOf(pidsOf(devnet)[0] as number);
    expect(all).toEqual(expect.arrayContaining(pidsOf(devnet)));
    expect(all.every(runs)).toBe(true);
    expect(existsSync(devnet.folder)).toBe(true);

    await devnet.stop();
    expect(all.filter(runs)).toEqual([]);
    expect(folders()).toEqual([]);
    await devnet.stop(); // again is no fault
  });

  it('stops what it started and nothing else that looks the same', async () => {
    const other = await start(comesUp());
    const stranger = spawn('sleep', ['600'], { stdio: 'ignore' });
    strangers.push(stranger);
    const devnet = await start(comesUp());
    await devnet.stop();
    expect(pidsOf(other).every(runs)).toBe(true);
    expect(runs(stranger.pid as number)).toBe(true);
    expect(existsSync(other.folder)).toBe(true);
  });

  it('gives several at once ports and folders of their own', async () => {
    const devnets = await Promise.all(Array.from({ length: 6 }, () => start(comesUp())));
    const ports = devnets.map(({ gatewayUrl }) => Number(new URL(gatewayUrl).port) - 10);
    expect(new Set(devnets.map(({ folder }) => folder)).size).toBe(6);
    ports.sort((a, b) => a - b).forEach((port, i) => {
      expect(port).toBeGreaterThanOrEqual((ports[i - 1] ?? 27_000) + 80);
      expect(port + 80).toBeLessThanOrEqual(32_768); // the system gives the ports from there to anyone
    });
  });

  it('passes the settings on, and takes none but those it names from the environment', async () => {
    const tell = `${comesUp()}echo "$DEVNET_BIN|$DEVNET_IDENTITY|\${DEVNET_WAIT:-none}|$DEVNET_PORT" >"$DEVNET_DIR/logs/settings.log"\n`;
    const told = (devnet: RunningDevnet): string => readFileSync(join(devnet.folder, 'logs', 'settings.log'), 'utf8').trim();
    vi.stubEnv('DEVNET_DIR', temp);
    vi.stubEnv('DEVNET_PORT', '18080');
    vi.stubEnv('DEVNET_IDENTITY', '1');
    const plain = await start(tell);
    expect(told(plain)).toMatch(/^\|0\|none\|(2[7-9]|3[0-2])\d{3}$/);
    expect(plain.folder).not.toBe(temp);
    vi.stubEnv('DEVNET_WAIT', '33');
    vi.stubEnv('DEVNET_BIN', '/programs');
    expect(told(await start(tell))).toMatch(/^\/programs\|0\|33\|/);
    const port = Number(told(plain).split('|')[3]);
    await plain.stop();
    expect(told(await start(tell, { identity: true, waitSeconds: 7, bin: '/others', port }))).toBe(`/others|1|7|${port}`);
  });

  it('finds the checkout by the environment, and the script beside the programs without one', async () => {
    const made = checkout(comesUp());
    vi.stubEnv('CEREBRAL_NODE_CHECKOUT', made);
    started.push(await launch());
    vi.stubEnv('CEREBRAL_NODE_CHECKOUT', '');
    copyFileSync(join(made, 'scripts', 'devnet.sh'), join(made, 'devnet.sh'));
    started.push(await launch({ bin: made }));
    expect(started).toHaveLength(2);
  });

  it('keeps the folder with its logs when asked to', async () => {
    const devnet = await start(comesUp(), { keepFolder: true });
    expect(devnet.logs()).toMatch(/gateway: gateway says hello[^]*validator-0: validator-0 says hello/);
    await devnet.stop();
    expect(existsSync(join(devnet.folder, 'logs', 'gateway.log'))).toBe(true);
  });

  it('reads what the script printed before many other words', async () => {
    const devnet = await start(`${comesUp()}for i in {1..200}; do echo "a line of the build, $i" >&2; done\n`);
    expect(devnet.processes).toHaveLength(2);
  });

  it('names its folder by its one full path', async () => {
    const link = join(temp, 'link');
    mkdirSync(join(temp, 'real'));
    symlinkSync(join(temp, 'real'), link);
    vi.stubEnv('TMPDIR', link);
    const devnet = await start(comesUp());
    expect(devnet.folder).toBe(join(realpathSync(temp), 'real', devnet.folder.split('/').at(-1) as string));
  });

  it('leaves the signals of the script and its programs as they are', async () => {
    const made = checkout('');
    // Each signal ends the shell that sends it to itself, unless somebody before it had it ignored.
    writeFileSync(
      join(made, 'scripts', 'devnet.sh'),
      `for s in PIPE INT TERM HUP; do bash -c "kill -$s \\$\\$; echo $s is ignored"; done 2>/dev/null\necho "asked all"\nexit 1\n`,
    );
    const { message } = await failure(launch({ checkout: made }));
    expect(message).toContain('asked all');
    expect(message).not.toContain('is ignored');
  });

  it.skipIf(process.platform !== 'linux')('does not count a process that has ended and that nobody collects', async () => {
    // The parent leaves the group, lives on and never asks for its child.
    const out = join(temp, 'parent');
    vi.stubEnv('OUT', out);
    const devnet = await start(`${comesUp()}(sleep 600 & exec setsid sleep 600) >/dev/null 2>&1 &\necho "$!" >"$OUT"\nsleep 0.2\n`);
    const parent = Number(readFileSync(out, 'utf8'));
    try {
      await devnet.stop();
      expect(runs(parent)).toBe(true); // it left the group, so it is not stopped, which the README says
      expect(folders()).toEqual([]);
    } finally {
      process.kill(parent, 'SIGKILL');
    }
  });

  it.skipIf(process.platform !== 'linux')('says so when it cannot tell that all have ended', async () => {
    const out = join(temp, 'parent');
    vi.stubEnv('OUT', out);
    const path = process.env['PATH'] as string;
    program('ps', '#!/bin/sh\nexit 1\n');
    const devnet = await start(`${comesUp()}(sleep 600 & exec setsid sleep 600) >/dev/null 2>&1 &\necho "$!" >"$OUT"\nsleep 0.2\n`);
    vi.stubEnv('PATH', path);
    try {
      const error = await failure(devnet.stop());
      expect(error.code).toBe('stop_failed');
      expect(error.message).toContain(`kill -KILL -- -${devnet.group}`);
      expect(error.message).toContain('ps -A -ww -o pgid= -o pid= -o args=');
      expect(existsSync(devnet.folder)).toBe(true);
    } finally {
      process.kill(Number(readFileSync(out, 'utf8')), 'SIGKILL');
    }
  }, 30_000);

  it.skipIf(process.getuid?.() === 0)('tells a folder that is left from processes that are', async () => {
    const devnet = await start(`${comesUp()}mkdir "$DEVNET_DIR/locked"\ntouch "$DEVNET_DIR/locked/file"\nchmod 500 "$DEVNET_DIR/locked"\n`);
    const error = await failure(devnet.stop());
    chmodSync(join(devnet.folder, 'locked'), 0o700);
    expect([error.code, error.message]).toEqual(['folder_left', expect.stringContaining(devnet.folder)]);
    expect(error.message).not.toMatch(/may still run|kill/);
    expect(pidsOf(devnet).some(runs)).toBe(false);
  });

  it('stops when its guard is told to end', async () => {
    const devnet = await start(comesUp());
    process.kill(devnet.guard, 'SIGTERM');
    await until('nothing is left', () => !pidsOf(devnet).some(runs));
    await devnet.stop();
    expect(folders()).toEqual([]);
  });

  it('says how to clear up when what stops it was killed', async () => {
    const devnet = await start(comesUp());
    const group = devnet.group;
    process.kill(devnet.guard, 'SIGKILL');
    const error = await failure(devnet.stop());
    expect(error.code).toBe('stop_failed');
    expect(error.message).toContain(`kill -KILL -- -${group}`);
    expect(error.message).toContain(devnet.folder);
    expect(pidsOf(devnet).every(runs)).toBe(true);
    process.kill(-group, 'SIGKILL'); // the advice, which this follows
    await until('the group ends', () => !pidsOf(devnet).some(runs));
  });
});

describe('a start that fails leaves nothing and says why', () => {
  const cases: Array<[string, string, string, RegExp]> = [
    ['a program that ends', 'run validator-0 1\necho "$!" >"$OUT"\necho "devnet:   gateway: its last words" >&2\nfail "gateway ended; its last words are above"', 'start_failed', /its last words\n.*gateway ended/],
    ['the time', 'run validator-0 1\necho "$!" >"$OUT"\nfail "after 90 s it is not ready: the gateway does not answer for this chain"', 'start_timeout', /not ready: the gateway[^]*validator-0: validator-0 says hello/],
    ['a port that is taken', 'run validator-0 1\necho "$!" >"$OUT"\nfail "port 27081 is taken; DEVNET_PORT moves the devnet to other ports"', 'port_in_use', /port 27081 is taken/],
    ['a program that is not there', 'run validator-0 1\necho "$!" >"$OUT"\nfail "there is no program /x/cerebral-validator"', 'no_program', /there is no program \/x/],
    ['a script that names no gateway', 'run validator-0 1\necho "$!" >"$OUT"', 'start_failed', /did not name its gateway/],
  ];
  it.each(cases)('%s', async (_, body, code, words) => {
    const out = join(temp, 'pid');
    vi.stubEnv('OUT', out);
    const error = await failure(start(body));
    expect(error.name).toBe('DevnetError');
    expect(error.code).toBe(code);
    expect(error.message).toMatch(words);
    expect(runs(Number(readFileSync(out, 'utf8')))).toBe(false);
    expect(folders()).toEqual([]);
  });

  it('gives the end of a long log alone', async () => {
    const { message } = await failure(start('for i in {1..5000}; do echo "line $i"; done\nfail "over"'));
    expect(message).toMatch(/line 5000\ndevnet: over/);
    expect(message.split('\n').length).toBeLessThan(60);
  });

  it('a start that is called off', async () => {
    const out = join(temp, 'pid');
    vi.stubEnv('OUT', out);
    const leaving = new AbortController();
    const starting = failure(start('run validator-0 1\necho "$!" >"$OUT"\nsleep 600', { signal: leaving.signal }));
    await until('the program starts', () => existsSync(out) && readFileSync(out, 'utf8') !== '');
    leaving.abort();
    expect((await starting).code).toBe('aborted');
    expect(runs(Number(readFileSync(out, 'utf8')))).toBe(false);
    expect(folders()).toEqual([]);
    expect((await failure(start(comesUp(), { signal: AbortSignal.abort() }))).code).toBe('aborted');
  });

  it('a start that is called off at once, or while it looks for ports', async () => {
    const out = join(temp, 'started');
    vi.stubEnv('OUT', out);
    for (const later of [(work: () => void) => work(), queueMicrotask, setImmediate]) {
      const leaving = new AbortController();
      const starting = failure(start(`${comesUp()}touch "$OUT"\n`, { signal: leaving.signal }));
      later(() => leaving.abort());
      expect((await starting).code).toBe('aborted');
    }
    expect(folders()).toEqual([]);
  });

  it('a guard that ends before it started anything', async () => {
    const made = checkout(comesUp());
    program('bash', '#!/bin/sh\nexit 3\n');
    const error = await failure(launch({ checkout: made }));
    expect(error.message).toMatch(/ended with 3 before/);
    expect(error.message).toContain(join(realpathSync(temp), 'cerebral-harness.'));
    expect(error.message).not.toMatch(/-- -0|group 0|kill/);
    // The command that it gives finds what names the folder, and not itself.
    const [, command = ''] = /"(ps [^"]*)"/.exec(error.message) ?? [];
    const found = (): string => execFileSync('/bin/sh', ['-c', `${command} || true`], { encoding: 'utf8' });
    expect(found()).toBe('');
    const folder = join(realpathSync(temp), folders()[0] as string);
    const stray = spawn('/bin/sh', ['-c', 'sleep 600; :', folder], { stdio: 'ignore', detached: true });
    try {
      await until('it is found', () => found().includes(`${stray.pid} `));
    } finally {
      process.kill(-(stray.pid as number), 'SIGKILL');
    }
  });

  it('no folder for temporary files', async () => {
    const free = await start(comesUp());
    const port = Number(new URL(free.gatewayUrl).port) - 10;
    await free.stop();
    const made = checkout(comesUp());
    vi.stubEnv('TMPDIR', join(temp, 'none'));
    for (let i = 0; i < 2; i += 1) {
      const error = await failure(launch({ checkout: made, port }));
      expect([error.name, error.code, error.message]).toEqual(['DevnetError', 'start_failed', expect.stringContaining(join(temp, 'none'))]);
    }
  });

  it('no bash', async () => {
    const made = checkout(comesUp());
    vi.stubEnv('PATH', temp);
    expect((await failure(launch({ checkout: made }))).code).toBe('unsupported_platform');
    expect(folders()).toEqual([]);
  });

  it('no checkout', async () => {
    const none = await failure(launch());
    expect([none.code, none.message]).toEqual(['no_checkout', expect.stringMatching(/checkout.*CEREBRAL_NODE_CHECKOUT/)]);
    const wrong = await failure(launch({ checkout: temp }));
    expect([wrong.code, wrong.message]).toEqual(['no_checkout', expect.stringContaining(join(temp, 'scripts', 'devnet.sh'))]);
    const beside = await failure(launch({ bin: temp }));
    expect([beside.code, beside.message]).toEqual(['no_checkout', expect.stringContaining(join(temp, 'devnet.sh'))]);
  });

  it('a setting that is none', async () => {
    for (const options of [{ port: 80 }, { port: 65_457 }, { port: 27_080.5 }, { waitSeconds: 0 }, { waitSeconds: 1.5 }, { waitSeconds: 100_000 }]) {
      expect((await failure(start(comesUp(), options))).code).toBe('bad_option');
    }
    vi.stubEnv('DEVNET_WAIT', 'long');
    expect(await failure(start(comesUp()))).toMatchObject({ code: 'bad_option', message: expect.stringContaining('DEVNET_WAIT') });
  });

  it('a port in use, before the script runs', async () => {
    const free = await start(comesUp());
    const port = Number(new URL(free.gatewayUrl).port) - 10;
    // Of a devnet of this harness, although the stand-in listens on nothing.
    expect(await failure(start(comesUp(), { port }))).toMatchObject({ code: 'port_in_use' });
    await free.stop();
    // The ports that devnet.sh gives a new devnet. The one that is taken is named, so the block was given back each time.
    for (const offset of [0, 1, 2, 3, 4, 10, 11, 20, 21, 22, 23, 24]) {
      await listenOn(port + offset);
      const taken = await failure(start(comesUp(), { port }));
      expect([taken.code, taken.message]).toEqual(['port_in_use', expect.stringContaining(`Port ${port + offset} is taken`)]);
      const server = servers.pop() as Server;
      server.close();
      await once(server, 'close');
    }
    expect(folders()).toEqual([]);
  });
});

describe('a test process that ends without stopping it', () => {
  /** Run `code` with `launch` in a process of its own, and give the pids of its devnet once that is up. */
  async function run(code: string, detached = false): Promise<{ child: ChildProcess; pids: number[] }> {
    const file = join(temp, 'test.mjs');
    writeFileSync(
      file,
      `import { launch } from ${JSON.stringify(new URL('./devnet-process.ts', import.meta.url).href)};
const devnet = await launch({ checkout: ${JSON.stringify(checkout(comesUp()))} });
console.log(JSON.stringify([devnet.guard, ...devnet.processes.map(({ pid }) => pid)]));
${code}`,
    );
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', file], { stdio: ['ignore', 'pipe', 'ignore'], detached });
    strangers.push(child);
    const [line] = (await once(child.stdout as NodeJS.ReadableStream, 'data')) as [Buffer];
    return { child, pids: JSON.parse(line.toString()) };
  }
  const gone = async ({ child, pids }: { child: ChildProcess; pids: number[] }): Promise<void> => {
    expect(pids).toHaveLength(3);
    if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
    await until('nothing is left', () => !pids.some(runs));
    expect(folders()).toEqual([]);
  };

  it.each(['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGKILL'] as const)('by %s', async (signal) => {
    const test = await run('setInterval(() => {}, 1000);');
    expect(test.pids.every(runs)).toBe(true);
    test.child.kill(signal);
    await gone(test);
    expect(test.child.signalCode).toBe(signal); // the harness changes nothing about how a signal ends the process
  });

  it('by a signal to its whole group, as Ctrl-C sends it', async () => {
    const test = await run('setInterval(() => {}, 1000);', true);
    process.kill(-(test.child.pid as number), 'SIGKILL');
    await gone(test);
  });

  it('before its guard has begun', async () => {
    // A guard that is slow to start finds nobody to write to.
    const [begun, pids] = [join(temp, 'begun'), join(temp, 'pids')];
    const made = checkout(`${comesUp()}echo "$!" >"$OUT"\n`);
    vi.stubEnv('OUT', pids);
    const bash = execFileSync('bash', ['-c', 'echo "$BASH"'], { encoding: 'utf8' }).trim();
    program('bash', `#!/bin/sh\nif mkdir '${begun}' 2>/dev/null; then sleep 0.4; fi\nexec '${bash}' "$@"\n`);
    const file = join(temp, 'late.mjs');
    writeFileSync(file, `import { launch } from ${JSON.stringify(new URL('./devnet-process.ts', import.meta.url).href)};\nawait launch({ checkout: ${JSON.stringify(made)} });`);
    const child = spawn(process.execPath, [file], { stdio: 'ignore' });
    strangers.push(child);
    await until('the guard begins', () => existsSync(begun));
    child.kill('SIGKILL');
    try {
      await until('nothing is left', () => folders().length === 0);
    } finally {
      if (existsSync(pids)) {
        const left = groupOf(Number(readFileSync(pids, 'utf8')));
        for (const pid of left) process.kill(pid, 'SIGKILL');
        expect(left).toEqual([]);
      }
    }
  }, 20_000);

  it('by the end of a worker thread alone', async () => {
    // Test runners run test files in threads, and end them so.
    const code = `import { parentPort } from 'node:worker_threads';
const { launch } = await import(${JSON.stringify(new URL('./devnet-process.ts', import.meta.url).href)});
const devnet = await launch({ checkout: ${JSON.stringify(checkout(comesUp()))} });
parentPort.postMessage([devnet.guard, ...devnet.processes.map(({ pid }) => pid)]);
setInterval(() => {}, 1000);`;
    const file = join(temp, 'worker.mjs');
    writeFileSync(file, code);
    const worker = new Worker(file, { execArgv: ['--disable-warning=ExperimentalWarning'], env: { ...process.env } });
    const [pids] = (await once(worker, 'message')) as [number[]];
    expect(pids).toHaveLength(3);
    expect(pids.every(runs)).toBe(true);
    await worker.terminate();
    await until('nothing is left', () => !pids.some(runs));
    expect(folders()).toEqual([]);
  });

  it.each([
    ['an error that nothing catches', "throw new Error('a test that fails');", 1],
    ['process.exit', 'process.exit(3);', 3],
    ['its own end, which the devnet does not hold up', '', 0],
    ['a stop that nothing else waits for', 'await devnet.stop(); process.exitCode = 5;', 5],
  ])('by %s', async (_, code, exitCode) => {
    const test = await run(code);
    await gone(test);
    expect(test.child.exitCode).toBe(exitCode);
  });
});
