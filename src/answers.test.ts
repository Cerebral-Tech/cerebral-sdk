import { describe, expect, it } from 'vitest';
import { contentId, decodeAnswer } from './answers.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { CHECKS } from './gateway.generated.js';
import { readJson } from './gateway-helpers.js';

const document = readJson('contract/openapi.json');
type Example = { name: string; schema: keyof typeof CHECKS; value: any };

// Every example of an answer. The node's tests hold each to be what a devnet said.
const EXAMPLES: Example[] = Object.entries<any>(document.paths).flatMap(([path, methods]) =>
  Object.values<any>(methods).flatMap((operation) =>
    Object.entries<any>(operation.responses).flatMap(([status, response]) => {
      const content = response.content?.['application/json'];
      if (path === '/rpc' || !status.startsWith('2') || !content?.examples) return [];
      const schema = content.schema.$ref.split('/').pop();
      return Object.entries<any>(content.examples).map(([name, { value }]) => ({ name: `${path} ${name}`, schema, value }));
    }),
  ),
);
const example = (schema: string): any => EXAMPLES.find((one) => one.schema === schema)?.value;

function fault(schema: keyof typeof CHECKS, value: unknown): CerebralError {
  try {
    decodeAnswer(schema, value, '/v1/x');
  } catch (error) {
    if (CerebralError.is(error)) return error;
    throw error;
  }
  throw new Error('the answer was taken');
}

/** The path to every field in a value. */
function* fields(value: any, at: string[] = []): Generator<string[]> {
  if (value === null || typeof value !== 'object') return;
  for (const [name, inner] of Object.entries(value)) {
    if (!Array.isArray(value)) yield [...at, name];
    yield* fields(inner, [...at, name]);
  }
}

/** A copy with the field at `path` changed. */
function changed(value: any, path: string[], change: (holder: any, name: string) => void): any {
  const copy = structuredClone(value);
  change(path.slice(0, -1).reduce((inner, name) => inner[name], copy), path.at(-1) as string);
  return copy;
}

function camel(value: any): any {
  if (Array.isArray(value)) return value.map(camel);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name.replace(/_(.)/g, (_, c) => c.toUpperCase()), camel(inner)]));
}

/** Fields that an older node leaves out. */
const OLDER_LACK = new Set(['name', 'names']);

describe('the answers of a gateway', () => {
  it('has an example for the answer of nearly every route', () => {
    expect(new Set(EXAMPLES.map(({ schema }) => schema)).size).toBeGreaterThanOrEqual(18);
  });

  it.each(EXAMPLES)('reads $name', ({ schema, value }) => {
    expect(decodeAnswer(schema, value, '/v1/x')).toEqual(camel(value));
  });

  it.each(EXAMPLES)('names each field that $name lacks, or has of another type', ({ schema, value }) => {
    // An older node leaves these out. GIVEN below holds them.
    for (const path of [...fields(value)].filter((path) => !(path.length === 1 && OLDER_LACK.has(path[0] as string) && schema !== 'NameRecord'))) {
      const lacking = fault(schema, changed(value, path, (holder, field) => delete holder[field]));
      expect(lacking.code).toBe(CerebralErrorCode.BadAnswer);
      expect(lacking.message).toContain(path.at(-1));
      const wrong = fault(schema, changed(value, path, (holder, field) => (holder[field] = { of: 'another type' })));
      expect(wrong.message).toContain(path.at(-1));
    }
  });

  it.each(EXAMPLES)('passes over a field that it does not know in $name', ({ schema, value }) => {
    const more = structuredClone(value);
    more.new_field = { of: 'a later version' };
    for (const path of fields(value)) {
      const inner = path.reduce((holder, name) => holder[name], more);
      if (inner !== null && typeof inner === 'object' && !Array.isArray(inner)) inner.new_field = 1;
    }
    expect(decodeAnswer(schema, more, '/v1/x')).toEqual(decodeAnswer(schema, value, '/v1/x'));
  });

  it('refuses an amount that is a number, and a count that a number cannot hold', () => {
    for (const [field, wrong] of [
      ['balance', 5], ['balance', '-5'], ['balance', '05'], ['balance', '1e9'], ['nonce', '5'], ['nonce', -1], ['nonce', 1.5], ['nonce', 2 ** 53],
      ['account', `0x${'aa'.repeat(32)}`], ['exists', 'true'],
    ] as const) {
      expect(fault('AccountState', { ...example('AccountState'), [field]: wrong }).message).toContain(`'${field}'`);
    }
  });

  it('takes no list, text or null for an object, nor the reverse', () => {
    for (const value of [null, [], 'text', 5, undefined]) {
      expect(fault('ChainStatus', value).code).toBe(CerebralErrorCode.BadAnswer);
    }
    expect(fault('Block', { ...example('Block'), tx_ids: 'none' }).message).toContain("'tx_ids'");
    expect(fault('Block', { ...example('Block'), tx_ids: ['none'] }).message).toContain("'tx_ids[0]'");
  });

  it('keeps no value of the answer in the error', () => {
    expect(fault('AccountState', { ...example('AccountState'), balance: 'a private value' }).message).not.toContain('private');
  });

  it('gives an item that it does not know as unknown, with what was sent', () => {
    const later = { type: 'reward_paid', height: 4, to: 'x' };
    const block = { ...example('Block'), transitions: [later] };
    expect(decodeAnswer('Block', block, '/v1/x')).toMatchObject({ transitions: [{ type: 'unknown', sent: later }] });
    const tx = { ...example('Transaction'), kind: 'name_transfer', fields: { name: 'y' } };
    expect(decodeAnswer('Transaction', tx, '/v1/x')).toEqual({ kind: 'unknown', sent: tx });
    expect(fault('Block', { ...block, transitions: [{ height: 4 }] }).message).toContain("'transitions[0].type'");
  });

  it('reads the parent of a block event where it is given, and refuses one of another form', () => {
    const event = { type: 'block', height: 4, hash: 'ab'.repeat(32), tx_count: 0, transition_count: 0 };
    expect(decodeAnswer('StreamEvent', event, '/v1/x')).not.toHaveProperty('parent');
    expect(decodeAnswer('StreamEvent', { ...event, parent: 'cd'.repeat(32) }, '/v1/x')).toMatchObject({ parent: 'cd'.repeat(32) });
    for (const parent of [null, 5, 'xyz']) {
      expect(fault('StreamEvent', { ...event, parent }).message).toContain("'parent'");
    }
  });

  // What newer nodes give, by the answer that has it. A node from before gives none of it.
  const GIVEN: Array<[keyof typeof CHECKS, string]> = [['AccountState', 'name'], ['Transaction', 'names'], ['History', 'names']];

  it.each(GIVEN)('reads the %s of an older node, which has no %s, and refuses one of another form', (schema, field) => {
    const examples = EXAMPLES.filter((one) => one.schema === schema);
    expect(examples.length).toBeGreaterThan(0);
    for (const { value } of examples) {
      const { [field]: given, ...older } = value;
      expect(given).toBeDefined();
      expect(decodeAnswer(schema, older, '/v1/x')).not.toHaveProperty(field);
      expect(decodeAnswer(schema, value, '/v1/x')).toMatchObject({ ...camel(older), [field]: given });
      for (const bad of [5, 'Eve Ltd', [{ account: 'x', name: 'eve' }], [{ account: `00${'ab'.repeat(32)}`, name: 'pay eve now' }]]) {
        const { message } = fault(schema, { ...value, [field]: bad });
        expect(message).toContain(`'${field}`);
        expect(message).not.toMatch(/eve/i);
      }
    }
  });

  it('takes a name by its form alone, so that a later rule keeps nobody from a balance', () => {
    const named = (name: unknown) => ({ ...example('AccountState'), name });
    for (const name of [null, 'a', '5k', 'shop-20261', 'z'.repeat(32), `a${'-b'.repeat(15)}`]) expect(decodeAnswer('AccountState', named(name), '/v1/x')).toMatchObject({ name });
    for (const name of ['', 'z'.repeat(33), `a${'-b'.repeat(16)}`, 'a--b', '-a', 'a-', 'A', 'a\n', 'a b']) expect(fault('AccountState', named(name)).message).toContain("'name'");
  });

  it('takes a new word for a state', () => {
    expect(decodeAnswer('NetworkStatus', { ...example('NetworkStatus'), state: 'resting' }, '/v1/x')).toMatchObject({ state: 'resting' });
  });
});

describe('the id of what a transaction says', () => {
  const { chain_id: chain } = example('ChainStatus');
  // The example of an attestation is of another devnet, whose chain the document does not name.
  const known = EXAMPLES.filter(({ schema, value }) => schema === 'Transaction' && value.kind !== 'identity_attest');
  const idOf = (value: any, chainId = chain): string | undefined => contentId(chainId, decodeAnswer('Transaction', value, '/v1/x'));

  it.each(known)('is the id of $name, on its chain and with its values alone', ({ value }) => {
    expect(idOf(value)).toBe(value.id);
    expect(idOf(value, 'ab'.repeat(32))).not.toBe(value.id);
    expect(idOf({ ...value, nonce: value.nonce + 1 })).not.toBe(value.id);
    expect(idOf({ ...value, fields: { ...value.fields, amount: '1', name: 'other' } })).not.toBe(value.id);
  });

  it('is none for a kind that this SDK does not know', () => {
    expect(contentId(chain, { kind: 'unknown', sent: {} })).toBeUndefined();
  });
});
