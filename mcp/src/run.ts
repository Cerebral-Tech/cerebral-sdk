/** Runs the server over stdio. An AI client starts it and ends it by closing its input. `main.ts` is the program, and a test runs it with a stand-in for a language model. */

import { Console } from 'node:console';
import { StdioServerTransport, serveStdio } from '@modelcontextprotocol/server/stdio';
import { direct } from './direct.js';
import type { AnswerModel } from './observer/answers.js';
import { Observer } from './observer/observer.js';
import { createServer } from './server.js';
import { readSettings, type Settings } from './settings.js';
import { ChainTools } from './tools.js';

// Only messages of the protocol may go to stdout, so whatever prints does so to stderr.
globalThis.console = new Console(process.stderr, process.stderr);
// Where nobody reads the log any more, a line of it fails. That must not end the process, which may have a submit under way.
process.stderr.on('error', () => undefined);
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

/** The end of the connection, whatever ended it: the input is over, nobody reads the output, or a line is too long. The MCP SDK closes this in each case, and not when it only puts one server object in place of another. */
class Wire extends StdioServerTransport {
  private readonly gone: () => void;
  constructor(gone: () => void) {
    super();
    this.gone = gone;
  }
  override async close(): Promise<void> {
    this.gone();
    await super.close();
  }
}

/** Serve until the connection ends. `model` chooses what an answer of the observer mentions, and code does when there is none or it takes longer than `modelMs`. */
export function run(model?: AnswerModel, modelMs?: number): void {
  const settings = settingsOf();
  if (!settings) {
    return;
  }
  const { gatewayUrl, chainId, submit, observe, observeFrom } = settings;
  const observer = observe ? new Observer({ gatewayUrl, chainId, from: observeFrom, fetch: direct }) : undefined;
  observer?.start();
  const tools = new ChainTools({ gatewayUrl, chainId, submit, fetch: direct, observer: observer && { observer, model, modelMs } });
  // End the process, at once when nothing is under way.
  const leave = (): void => {
    observer?.stop();
    setTimeout(() => process.exit(), LEAVE_MS).unref();
  };
  // An error of the protocol may hold the line that was read, so the log says only that there was one.
  serveStdio(() => createServer(tools, log), { transport: new Wire(leave), onerror: () => log('a message could not be read or answered') });
  log(`ready. Submitting is ${submit ? 'on' : 'off'}. The observer is ${observe ? `on, with ${model ? 'a model that orders its answers' : 'answers in the order of code'}` : 'off'}.`);
}
