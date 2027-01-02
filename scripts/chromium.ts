/**
 * A Chromium driven over its debugging port, with what Node has: tabs that
 * open, run a script and close. It starts the browser that CHROMIUM names and
 * downloads none.
 */

import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Answer = { id?: number; sessionId?: string; result?: any; error?: { message: string } };

/** A page of the browser. */
export interface Tab {
  /** What an expression gives in the page, awaited. */
  run<T>(expression: string): Promise<T>;
  close(): Promise<void>;
}

export class Chromium {
  private readonly waiting = new Map<number, (answer: Answer) => void>();
  private readonly socket: WebSocket;
  private readonly stop: () => Promise<void>;
  private next = 0;

  private constructor(socket: WebSocket, stop: () => Promise<void>) {
    this.socket = socket;
    this.stop = stop;
    socket.onmessage = ({ data }) => {
      const answer = JSON.parse(String(data)) as Answer;
      if (answer.id !== undefined) this.waiting.get(answer.id)?.(answer);
    };
  }

  static async start(program: string): Promise<Chromium> {
    const profile = mkdtempSync(join(tmpdir(), 'cerebral-tabs.'));
    const browser = spawn(program, [
      '--headless', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu',
      // A tab that is not shown runs as one that is, so that both are busy.
      '--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', 'about:blank',
    ]);
    const address = await new Promise<string>((done, fail) => {
      let said = '';
      browser.stderr.on('data', (text) => {
        said += String(text);
        const found = /DevTools listening on (ws:\S+)/.exec(said)?.[1];
        if (found) done(found);
      });
      browser.on('error', fail);
      browser.on('exit', () => fail(new Error(`the browser ended: ${said.slice(-500)}`)));
    });
    const socket = new WebSocket(address);
    await new Promise((done, fail) => ((socket.onopen = done), (socket.onerror = fail)));
    return new Chromium(socket, async () => {
      const ended = new Promise((done) => browser.once('exit', done));
      browser.kill();
      await ended;
      // Its other processes end a moment later, and write until then.
      for (let time = 0; time < 20; time += 1) {
        await new Promise((done) => setTimeout(done, 100));
        try {
          return rmSync(profile, { recursive: true });
        } catch {
          // again
        }
      }
      console.error(`the browser's profile is left in ${profile}`);
    });
  }

  private send(method: string, params: object = {}, sessionId?: string): Promise<any> {
    const id = (this.next += 1);
    return new Promise((done, fail) => {
      this.waiting.set(id, ({ result, error }) => {
        this.waiting.delete(id);
        if (error) fail(new Error(`${method}: ${error.message}`));
        else done(result);
      });
      this.socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  /** Open a tab, once its page has said that it is ready by a `ready` of its own. */
  async open(url: string): Promise<Tab> {
    const { targetId } = await this.send('Target.createTarget', { url });
    const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
    const run = async <T>(expression: string): Promise<T> => {
      const { result, exceptionDetails } = await this.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
      if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
      return result.value as T;
    };
    while (!(await run('globalThis.ready === true').catch(() => false))) await new Promise((done) => setTimeout(done, 10));
    return { run, close: async () => void (await this.send('Target.closeTarget', { targetId })) };
  }

  /** The browser's version, and how many processes run its pages. */
  async about(): Promise<{ version: string; pages: number }> {
    const [{ product }, { processInfo }] = [await this.send('Browser.getVersion'), await this.send('SystemInfo.getProcessInfo')];
    return { version: product, pages: processInfo.filter(({ type }: { type: string }) => type === 'renderer').length };
  }

  async end(): Promise<void> {
    this.socket.close();
    await this.stop();
  }
}
