import { describe, expect, it } from 'vitest';
import { fault, type Schema } from './schema.js';

const schema: Schema = {
  type: 'object',
  additionalProperties: false,
  required: ['name'],
  properties: {
    name: { type: 'string', pattern: '^[a-z]{1,4}$' },
    word: { type: 'string', enum: ['on', 'off'] },
    long: { type: 'string', minLength: 2, maxLength: 3 },
    count: { type: 'integer', minimum: 1, maximum: 5 },
    is: { type: 'boolean' },
    height: { type: ['integer', 'null'], minimum: 1, maximum: 5 },
    none: { type: ['string', 'null'], pattern: '^x$' },
    listed: { type: ['string', 'null'], enum: ['on'] },
    list: { type: 'array', maxItems: 2, items: { type: 'integer', minimum: 0, maximum: 9 } },
  },
};

describe('what a value may be', () => {
  it('takes what the schema allows', () => {
    expect(fault(schema, { name: 'abc' })).toBeUndefined();
    expect(fault(schema, { name: 'a', word: 'on', long: 'ab', count: 5, is: false, none: null, list: [0, 9] })).toBeUndefined();
    expect(fault(schema, { name: 'a', none: 'x', height: null })).toBeUndefined();
    expect(fault(schema, { name: 'a', height: 5 })).toBeUndefined();
  });

  it.each([
    ['no object', 'abc'],
    ['a list', []],
    ['null', null],
    ['nothing', undefined],
    ['a missing field', {}],
    ['a field too many', { name: 'a', more: 1 }],
    ['a field of the prototype', { name: 'a', constructor: 1 }],
    ['another form', { name: 'ABC' }],
    ['a line end after the form', { name: 'abc\n' }],
    ['another type', { name: 1 }],
    ['a word that is not listed', { name: 'a', word: 'maybe' }],
    ['too short', { name: 'a', long: 'a' }],
    ['too long', { name: 'a', long: 'abcd' }],
    ['a fraction', { name: 'a', count: 1.5 }],
    ['a number as text', { name: 'a', count: '1' }],
    ['too small', { name: 'a', count: 0 }],
    ['too large', { name: 'a', count: 6 }],
    ['too large where null may be', { name: 'a', height: 6 }],
    ['text where null may be', { name: 'a', height: '5' }],
    ['no boolean', { name: 'a', is: 'true' }],
    ['a list too long', { name: 'a', list: [1, 2, 3] }],
    ['an item', { name: 'a', list: [1, 10] }],
    ['null that is not among the words', { name: 'a', listed: null }],
    ['null where it may not be', { name: null }],
  ])('refuses %s', (_, value) => {
    expect(fault(schema, value)).toBeTypeOf('string');
  });

  it('names the field and never the value or a name it does not know', () => {
    const secret = 'c0ffee'.repeat(8);
    expect(fault(schema, { name: secret })).toMatch(/^name /);
    expect(fault(schema, { name: secret })).not.toContain(secret);
    expect(fault(schema, { name: 'a', [secret]: 1 })).not.toContain(secret);
    expect(fault(schema, { name: 'a', list: [1, 10] })).toMatch(/^list\[1\] /);
  });
});
