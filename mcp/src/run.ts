/** Runs the server over stdio. An AI client starts it and ends it by closing its input. `main.ts` is the program, and a test runs it with a stand-in for a language model. */

import { Console } from 'node:console';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { direct } from './direct.js';
import type { AnswerModel } from './observer/answers.js';
import { Observer } from './observer/observer.js';
import { createServer } from './server.js';
import { readSettings, type Settings } from './settings.js';
import { ChainTools } from './tools.js';

// Only messages of the protocol may go to stdout, so whatever prints does so to stderr.
globalThis.console = new Console(process.stderr, process.stderr);
const log = (line: string): void => void process.stderr.write(`cerebral-mcp: ${line}\n`);

function settingsOf(): Settings | undefined {
  try {
    if (process.argv.length > 2) {
      throw new Error('It takes no arguments. Its settings are in the environment: CEREBRAL_GATEWAY_URL, CEREBRAL_CHAIN_ID, CEREBRAL_MCP_SUBMIT, CEREBRAL_OBSERVER and CEREBRAL_OBSERVER_FROM.');
    }
    return readSettings(process.env);
  } catch (error) {
    log((error as Error).message);
    process.exitCode = 2;
    return undefined;
  }
}

/** How long what is under way may still take once the client is gone. Nobody reads its answer. */
const LEAVE_MS = 1_000;

/** Serve until the input ends. `model` words the answers of the observer, and code does when there is none or it takes longer than `modelMs`. */
export function run(model?: AnswerModel, modelMs?: number): void {
  const settings = settingsOf();
  let observer: Observer | undefined;
  // End the process, at once when nothing is under way. The end of the input alone tells that the client is gone: the
  // MCP SDK also closes a server when a client that asked what it speaks opens with a handshake.
  const leave = (): void => {
    observer?.stop();
    setTimeout(() => process.exit(), LEAVE_MS).unref();
  };
  process.stdin.once('end', leave).once('close', leave);
  if (!settings) {
    return;
  }
  const { gatewayUrl, chainId, submit, observe, observeFrom } = settings;
  if (observe) {
    observer = new Observer({ gatewayUrl, chainId, from: observeFrom, fetch: direct });
    observer.start();
  }
  const tools = new ChainTools({ gatewayUrl, chainId, submit, fetch: direct, observer: observer && { observer, model, modelMs } });
  // An error of the protocol may hold the line that was read, so the log says only that there was one.
  serveStdio(() => createServer(tools, log), { onerror: () => log('a message could not be read or answered') });
  log(`ready. Submitting is ${submit ? 'on' : 'off'}. The observer is ${observe ? `on, with its answers worded by ${model ? 'a model' : 'code'}` : 'off'}.`);
}
