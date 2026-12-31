/** What the server's own code may reach: nothing that signs, and no way to the network but the SDK's client. */

import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const folder = new URL('./', import.meta.url);
const files = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts'));
const read = (name: string): string => readFileSync(new URL(name, folder), 'utf8');

describe('the code of the server', () => {
  it('takes from the SDK what reads and checks, and nothing that signs, builds or holds a key', () => {
    const names = files.flatMap((name) =>
      [...read(name).matchAll(/import (?:type )?\{([^}]*)\} from '@cerebral\/sdk'/g)].flatMap(([, list = '']) => list.split(',').map((one) => one.trim()).filter(Boolean)),
    );
    expect([...new Set(names)].sort()).toEqual([
      'CerebralError', 'CerebralErrorCode', 'Gateway', 'GatewayClient', 'GatewayFetch', 'GatewayResponse', 'MAX_TX_BYTES', 'MIN_TX_BYTES', 'SignedTx', 'decodeSignedTx', 'hexToBytes',
      'isKnownReason', 'transactionId', 'verifySignedTx',
    ]);
  });

  it('imports no other way to the network or to a key', () => {
    const modules = files.flatMap((name) => [...read(name).matchAll(/(?:^import [^;]*?from |import\()\s*'([^'.][^']*)'/gm)].map(([, module]) => module));
    expect([...new Set(modules)].sort()).toEqual(['@cerebral/sdk', '@modelcontextprotocol/server', '@modelcontextprotocol/server/stdio', 'node:console', 'node:fs', 'node:http', 'node:https']);
    expect(files.filter((name) => /'node:https?'/.test(read(name)))).toEqual(['direct.ts']);
    for (const name of files) {
      expect(read(name)).not.toMatch(/globalThis\.fetch|[^.\w]fetch\(|WebSocket|require\(/);
    }
  });

  it('has no language model and no way to one', () => {
    expect(files).toContain('observer/answers.ts');
    for (const name of files) expect(read(name)).not.toMatch(/anthropic|openai|api[_-]?key|\/v1\/(messages|chat|completions)/i);
    expect(read('main.ts')).toMatch(/^run\(\);$/m); // it is given none
  });

  it('writes no file', () => {
    for (const name of files) expect(read(name)).not.toMatch(/writeFile|appendFile|createWriteStream|mkdir/);
  });

  it('needs the SDK and the MCP server at run time, and is not published', () => {
    const { dependencies, private: isPrivate } = JSON.parse(readFileSync(new URL('../package.json', folder), 'utf8'));
    expect(Object.keys(dependencies)).toEqual(['@cerebral/sdk', '@modelcontextprotocol/server']);
    expect(isPrivate).toBe(true);
  });
});
