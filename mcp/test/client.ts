/** A real MCP client of the built server, which runs as a process of its own and is spoken to over stdio, as an AI client does. */

import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

export const SERVER = fileURLToPath(new URL('../dist/main.js', import.meta.url));
/** The revision of the protocol without a handshake, and the last with one. */
export const REVISIONS = ['2026-07-28', '2025-11-25'] as const;

export interface Connected {
  client: Client;
  /** Call a tool. The client holds what it gives to the tool's output schema. */
  call(name: string, args?: Record<string, unknown>): Promise<any>;
  /** What the server wrote to stderr so far. */
  log(): string;
}

/** Start the server with these settings and connect to it. `node` are options of the server's Node. */
async function connect(env: Record<string, string>, revision: (typeof REVISIONS)[number], node: string[], server: string): Promise<Connected> {
  const transport = new StdioClientTransport({ command: process.execPath, args: [...node, server], env, stderr: 'pipe' });
  let log = '';
  transport.stderr?.on('data', (chunk: Buffer) => (log += chunk.toString()));
  const client = new Client(
    { name: 'cerebral-mcp-test', version: '0' },
    { versionNegotiation: { mode: revision === '2025-11-25' ? 'legacy' : { pin: revision } } },
  );
  try {
    await client.connect(transport);
    await client.listTools(); // from here on it knows the output schemas
  } catch (error) {
    await client.close();
    throw error;
  }
  return {
    client,
    log: () => log,
    async call(name, args = {}) {
      const result = await client.callTool({ name, arguments: args });
      const [block] = result.content;
      if (result.content.length !== 1 || block?.type !== 'text') throw new Error(`${name} gave no single text`);
      return { isError: result.isError === true, ...JSON.parse(block.text) };
    },
  };
}

/** Do `work` with a server, and end it also when `work` throws. A server that is left would keep the test process from ending. */
export async function served(
  env: Record<string, string>,
  work: (server: Connected) => Promise<void>,
  { revision = '2026-07-28', node = [], server: program = SERVER }: { revision?: (typeof REVISIONS)[number]; node?: string[]; server?: string } = {},
): Promise<Connected> {
  const server = await connect(env, revision, node, program);
  try {
    await work(server);
  } finally {
    await server.client.close();
  }
  return server;
}
