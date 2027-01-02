import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { generate } from './generate-gateway.ts';

const text = (path: string): string => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), 'utf8');
const document = JSON.parse(text('contract/openapi.json'));
const commit = /^commit=(.*)$/m.exec(text('contract/SOURCE'))?.[1] as string;

describe('the copy of the contract', () => {
  it('is the one its hash names', () => {
    const hash = createHash('sha256').update(text('contract/openapi.json')).digest('hex');
    expect(text('contract/SHA256SUMS')).toBe(`${hash}  openapi.json\n`);
  });

  it('is what the generated module was written from', () => {
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    expect(generate(document, commit)).toBe(text('src/gateway.generated.ts'));
  });

  it('stops the generator at a form that it does not read', () => {
    const changed = (change: (schemas: any) => void): (() => string) => {
      const copy = structuredClone(document);
      change(copy.components.schemas);
      return () => generate(copy, commit);
    };
    expect(changed((s) => s.ChainStatus.required.pop())).toThrow('ChainStatus.fee_refusals: a field that is not required');
    expect(changed((s) => (s.AccountState.properties.balance = { type: 'number' }))).toThrow('AccountStateBalance: a form');
  });

  it('reads a field of newer nodes where it is given, also once the document names it', () => {
    const newer = structuredClone(document);
    const { BlockEvent } = newer.components.schemas;
    BlockEvent.required.push('parent');
    BlockEvent.properties.parent = { $ref: '#/components/schemas/Hash', description: 'Hash of the block before.' };
    expect(generate(newer, commit)).toBe(generate(document, commit));
    expect(generate(document, commit)).toContain('  parent?: Hex;');
  });

  it('has the names of newer nodes in each answer where it is given, and stops where the document lost them', () => {
    const text = generate(document, commit);
    expect(text).toContain('  name?: string | null;');
    expect(text.match(/^ {2}names\?: NamedAccount\[\];$/gm)).toHaveLength(document.components.schemas.Transaction.oneOf.length + 1);
    const lost = structuredClone(document);
    delete lost.components.schemas.AccountState.properties.name;
    lost.components.schemas.AccountState.required = lost.components.schemas.AccountState.required.filter((name: string) => name !== 'name');
    expect(() => generate(lost, commit)).toThrow('AccountState.name: WHERE_GIVEN has no type for it');
  });
});
