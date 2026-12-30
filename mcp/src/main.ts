#!/usr/bin/env node
/** Runs the server over stdio. An AI client starts it and ends it by closing its input. */

import { Console } from 'node:console';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createServer } from './server.js';
import { readSettings, type Settings } from './settings.js';
import { ChainTools } from './tools.js';

// Only messages of the protocol may go to stdout, so whatever prints does so to stderr.
globalThis.console = new Console(process.stderr, process.stderr);
const log = (line: string): void => void process.stderr.write(`cerebral-mcp: ${line}\n`);

function start(): Settings | undefined {
  try {
    if (process.argv.length > 2) {
      throw new Error('It takes no arguments. Its settings are in the environment: CEREBRAL_GATEWAY_URL, CEREBRAL_CHAIN_ID and CEREBRAL_MCP_SUBMIT.');
    }
    return readSettings(process.env);
  } catch (error) {
    log((error as Error).message);
    process.exitCode = 2;
    return undefined;
  }
}

const settings = start();
if (settings) {
  const tools = new ChainTools(settings);
  // An error of the protocol may hold the line that was read, so the log says only that there was one.
  serveStdio(() => createServer(tools, log), { onerror: () => log('a message could not be read or answered') });
  log(`ready. Submitting is ${settings.submit ? 'on' : 'off'}.`);
}
