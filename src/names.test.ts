/** The rules of a name against the node's vectors, and the registration that is built and signed. */

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildInstantPayment, buildMandateCreate, buildNameRegister, buildProtectedPayment, buildRefund, checkBeforeSigning } from './build.js';
import { hexToBytes } from './codec.js';
import { CerebralError } from './errors.js';
import { HANDLE_RULE, checkName, looksOf, nameFromHex, readingOf } from './names.js';
import { decodeSignedTx, transactionId, type Transaction } from './tx.js';

const file = JSON.parse(readFileSync(new URL('../vectors/node/names.json', import.meta.url), 'utf8'));
const vector = (name: string): any => file.vectors.find((one: any) => one.name === name);
const RULES: Array<{ text: string; name_hex: string; reason: string | null; reading: string | null }> = vector('name_rules').names;
const FROM = '00b8b089bcd2a848709597af745e54d5c8b7ede7f25e6e837f50ed6c4752c5941c';
const TO = '00c38b63dc56369d23fee8b6403d90770caf52546e36e542976831f226a9311c4a';
const CHAIN = 'c1'.repeat(32);

/** The reason of a refusal, or its message where it has none, or `taken`. */
function reason(work: () => unknown): string {
  try {
    work();
    return 'taken';
  } catch (error) {
    if (!CerebralError.is(error)) throw error;
    return error.details?.reason ?? error.message;
  }
}
const register = (name: string, more: object = {}): Transaction => buildNameRegister(CHAIN, { from: FROM, nonce: 5, name, shown: HANDLE_RULE, ...more } as never);

describe('the rules of a name, by the vectors of the node', () => {
  it.each(RULES)('%# "$text" is $reason', ({ text, name_hex, reason: wanted, reading }) => {
    expect(reason(() => checkName(text))).toBe(wanted ?? 'taken');
    expect(reason(() => register(text))).toBe(wanted ?? 'taken');
    const byHand = { ...register('corner-shop'), body: { type: 'NameRegister', name: name_hex } } as Transaction;
    expect(reason(() => checkBeforeSigning(byHand))).toBe(wanted ?? 'taken');
    if (wanted === null) {
      expect(readingOf(text)).toBe(reading);
      expect(nameFromHex(name_hex)).toBe(text);
      expect(register(text).body).toEqual({ type: 'NameRegister', name: name_hex });
    }
  });

  it('refuses the first thing that is wrong, in the order of the node', () => {
    expect(reason(() => checkName('1--2'))).toBe('bad_name');
    expect(reason(() => checkName('12345'))).toBe('name_without_letter');
    expect(reason(() => checkName('1a23456'))).toBe('name_starts_with_digit');
    expect(reason(() => checkName('a'.repeat(33)))).toBe('bad_name');
    for (const no of ['a\0', 'a\n', ' a', '\u0430bc', 7, undefined, null]) expect(reason(() => checkName(no as string))).toBe('bad_name');
  });

  it('refuses bytes with something after their zeros, and never repeats a name', () => {
    expect(reason(() => nameFromHex(`61${'00'.repeat(30)}62`))).toBe('bad_name');
    for (const name of ['Thandi Mokoena', 'thandi-12345']) {
      for (const work of [() => checkName(name), () => register(name)]) {
        expect(work).toThrow();
        expect(work).not.toThrow(/thandi|12345/i);
      }
    }
  });
});

describe('a registration', () => {
  it.each(['tx_name_register', 'tx_name_register_longest'])('is the bytes of the node: %s', (name) => {
    const { bytes_hex, tx_id, fields } = vector(name);
    const signed = decodeSignedTx(hexToBytes(bytes_hex));
    const made = buildNameRegister(fields.chain_id, { from: `00${fields.signer}`, nonce: BigInt(fields.nonce), name: nameFromHex(fields.body.name), shown: HANDLE_RULE });
    expect(made).toEqual(signed.tx);
    expect(transactionId(made)).toBe(tx_id);
    expect(checkBeforeSigning(made)).toBeUndefined();
  });

  it('is not built until the text of the rule is given, so that nobody calls it with the field of a form', () => {
    for (const shown of [undefined, true, '', 'yes', HANDLE_RULE.slice(1)]) {
      expect(reason(() => register('corner-shop', { shown }))).toBe('rule_not_shown');
    }
    // @ts-expect-error A call without the rule does not compile.
    expect(reason(() => buildNameRegister(CHAIN, { from: FROM, nonce: 5, name: 'corner-shop' }))).toBe('rule_not_shown');
  });

  it('has a rule that says what rule NW3 asks a wallet to say', () => {
    for (const word of [/public/, /permanent/, /every payment/, /past/, /nobody can change or remove/i, /legal name/, /birth date/, /phone number/, /identity number/, /someone else/, /brand/]) expect(HANDLE_RULE).toMatch(word);
    expect(HANDLE_RULE.split(' ').length).toBeLessThan(50); // short enough to be read
  });
});

describe('a name in place of an account', () => {
  it('is refused by every builder that pays, in words that lead to the lookup', () => {
    const both = { from: FROM, nonce: 1, amount: '5' };
    for (const build of [
      () => buildInstantPayment(CHAIN, { ...both, to: 'corner-shop' }),
      () => buildRefund(CHAIN, { ...both, paymentId: 'ab'.repeat(32), to: 'corner-shop' }),
      () => buildProtectedPayment(CHAIN, { ...both, to: 'corner-shop', windowBlocks: 5 }),
      () => buildMandateCreate(CHAIN, { from: FROM, nonce: 1, payee: 'corner-shop', capPerPeriod: '5', periodBlocks: 1, termBlocks: 1 }),
      () => buildInstantPayment(CHAIN, { ...both, from: 'corner-shop', to: TO }),
    ]) {
      expect(reason(build)).toBe('name_in_place_of_account');
      expect(build).toThrow(/getName/);
      expect(build).not.toThrow(/corner/);
    }
    expect(reason(() => buildInstantPayment(CHAIN, { ...both, to: '@corner-shop' }))).toMatch(/^to must be/);
    expect(reason(() => buildInstantPayment(CHAIN, { ...both, to: TO }))).toBe('taken');
  });
});

describe('names that look alike', () => {
  it.each([
    ['modern-bank', 'rnodern-bank'], ['west', 'vvest'], ['dave', 'clave'], ['willow', 'wlllow'], ['ivy', 'lvy'], ['cape-5', 'cape-s'], ['corner-shop', 'c0rnershop'], ['paypal', 'pay-pa1'],
  ])('%s and %s', (one, other) => {
    expect(looksOf(one)).toBe(looksOf(other));
  });
  it('and those that do not', () => {
    for (const [one, other] of [['corner-shop', 'corner-shops'], ['thandi', 'thando'], ['anna', 'hanna']] as const) expect(looksOf(one)).not.toBe(looksOf(other));
  });
});
