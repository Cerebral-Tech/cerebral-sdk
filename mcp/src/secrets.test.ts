import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { readJson } from '../../src/gateway-helpers.js';
import { BIP39_WORDS } from './bip39.js';
import { maybeKey, maybeKeyInProse } from './secrets.js';

const KEY = '7e'.repeat(16) + '3c'.repeat(16); // a fixed test value
const BYTES = Buffer.from(Array.from({ length: 64 }, (_, i) => (i * 37 + 11) % 256)); // fixed test bytes
const WORDS = 'legal winner thank year wave sausage worth useful legal winner thank yellow'.split(' ');
const PEM_LIKE = '-----BEGIN PRIVATE' + ' KEY-----';
const B58 = '4wBqpZM9k69W87zdYXT2bRtLViWqTiJV3i2Kn9q7S6jT'; // 32 fixed bytes
const { accounts, payment } = readJson('recordings/gateway.json');

describe('a value that may be a private key', () => {
  it.each<[string, unknown]>([
    ['hex', KEY], ['hex with 0x', `0x${KEY}`], ['capitals', `0X${KEY.toUpperCase()}`], ['64 bytes', KEY + KEY], ['64 bytes with words before them', `my key is ${KEY}${KEY}`], ['hex in quotes', `"${KEY}"`],
    ['hex with blanks', KEY.match(/../g)!.join(' ')], ['hex with colons', KEY.match(/../g)!.join(':')], ['hex in groups', KEY.match(/.{8}/g)!.join(' ')],
    ['hex over two lines', `${KEY.slice(0, 32)}\n${KEY.slice(32)}`],
    ['words before it', `my key is ${KEY}`], ['pairs with words before them', `my key is ${KEY.match(/../g)!.join(':')}`],
    ['base64 of 32 bytes', BYTES.subarray(0, 32).toString('base64')], ['base64 of 64 bytes', BYTES.toString('base64')],
    ['base64url', BYTES.subarray(0, 32).toString('base64url')], ['base64 with words before it', `key: ${BYTES.subarray(0, 32).toString('base64')}`],
    ['base58', B58], ['PEM', '-----BEGIN PRIVATE' + ' KEY-----\nMC4C'], ['the name of one', 'the private key of my wallet'],
    ['a keystore', JSON.stringify({ version: 3, crypto: { ciphertext: 'aa' } })], ['a keystore that is no text', { crypto: { ciphertext: 'aa' } }],
    ['twelve words', WORDS.join(' ')], ['words with commas', WORDS.join(', ')], ['words on lines', WORDS.join('\n')],
    ['words with numbers', WORDS.map((word, i) => `${i + 1}. ${word}`).join(' ')], ['words with a text before them', `My phrase: ${WORDS.join(' ')}`],
    ['an inner value', { a: [{ b: KEY }] }], ['the name of a field', { [KEY]: 1 }], ['a list of words', WORDS],
  ])('is seen as %s', (_, value) => {
    expect(maybeKey(value)).toBe(true);
  });

  it.each<[string, string]>([
    ['with a word before the last', [...WORDS.slice(0, 11), 'and', WORDS[11]].join(' ')],
    ['in two halves', `the first six are ${WORDS.slice(0, 6).join(' ')} and the last six are ${WORDS.slice(6).join(' ')}`],
    ['in capitals', WORDS.join(' ').toUpperCase()], ['with strokes', WORDS.join('/')], ['with underscores', WORDS.join('_')],
  ])('is seen as twelve words %s, in a question too', (_, text) => {
    expect(maybeKey(text)).toBe(true);
    expect(maybeKeyInProse(text)).toBe(true);
  });

  it.each<[string, string]>([
    ['English, 57 words', 'What does this pattern mean, and can I trust that this account will only take the money when I buy something? I have a shop and there are about ten people who say that they want to pay me this way every week, but this one account is in your list and I do not know what that is about.'],
    ['English, 63 words', 'I run a small coffee shop and I want to know whether this account that wants to buy from me every week was seen in any pattern. If it was, can you say when that was, what the rule is, and what else could look the same? I would like to answer the person today, so please keep it short and use plain words.'],
    ['English, 89 words', 'Can you explain why this account shows up under refund series? The owner says it is a school that had to cancel a trip, so they give the money back to every family. Is there any other reason that you can see in this area, and what should I tell my client about it before we agree to work with them next year? It would also help me to know how many other people were part of it, and when the first and the last one of these took place on the chain.'],
    ['Afrikaans, 60 words', 'Hierdie rekening wil elke week by my winkel koop. Is dit in enige patroon gesien? As dit so is, wanneer was dit, wat is die re\u00ebl, en wat anders kan dieselfde lyk? Ek wil die persoon vandag antwoord, so hou dit asseblief kort en gebruik gewone woorde. Is daar iets wat ek moet weet voordat ek saam met hulle werk en die geld volgende week stuur?'],
    ['Afrikaans, 45 words', 'My ma kry elke maand geld van hierdie rekening af, en nou sien sy dat iemand van sirkels en terugbetalings praat. Wat beteken dit presies, hoe lank gaan dit al aan, en is daar ander mense wat in dieselfde tyd ook iets van daardie rekening gekry het?'],
  ])('is not seen in a long question: %s', (_, question) => {
    expect(question.split(/\s+/).length).toBeGreaterThanOrEqual(40);
    expect(question.length).toBeLessThanOrEqual(500);
    expect(maybeKeyInProse(question)).toBe(false);
  });

  it('is not seen in the prose of this repository, cut to the length of a question', () => {
    let pieces = 0;
    for (const file of ['README.md', 'mcp/README.md', 'docs/plans/x15-observer.md', 'docs/plans/c06-mcp-server.md', 'docs/plans/b10-gateway-transport.md']) {
      const prose = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8')
        .replace(/```[^]*?```/g, ' ').replace(/`[^`]*`/g, ' ').replace(/[|#*]/g, ' ').replace(/(private|secret) keys?|(recovery|seed) phrase|mnemonic/gi, 'thing').replace(/\s+/g, ' ');
      for (let i = 0; i + 500 <= prose.length; i += 250) {
        pieces += 1;
        expect([file, i, maybeKeyInProse(prose.slice(i, i + 500))]).toEqual([file, i, false]);
      }
    }
    expect(pieces).toBeGreaterThan(200);
  });

  it('is not seen where a word is told by a sentence of its own, which the record says', () => {
    expect(maybeKeyInProse(WORDS.map((word, i) => `the ${i + 1} is ${word}`).join(' '))).toBe(false);
  });

  it('counts the words of the list within 16 in a row', () => {
    const with_ = (n: number): string => [...WORDS.slice(0, 6), ...Array(n).fill('xx'), ...WORDS.slice(6)].join(' ');
    expect([maybeKeyInProse(with_(4)), maybeKeyInProse(with_(5))]).toEqual([true, false]);
  });

  it('is seen in a question as in a value, but for words that no list has', () => {
    for (const text of [KEY, PEM_LIKE, B58, WORDS.join(' ')]) expect(maybeKeyInProse(text)).toBe(true);
    const prose = 'Were there refunds that came from shops selling things without ever shipping them anywhere?';
    expect(maybeKeyInProse(prose)).toBe(false);
    expect(maybeKeyInProse(WORDS.slice(0, 11).join(' '))).toBe(false);
    // A phrase of another language has the form of one, which counts in a value and not in a question.
    const french = 'abaisser abandon abdiquer abeille abolir aborder aboutir aboyer abrasif abreuver abriter abroger';
    expect([maybeKey(french), maybeKeyInProse(french)]).toEqual([true, false]);
  });

  it('misses no phrase of the list, whose words are those of the standard', () => {
    const words = [...BIP39_WORDS];
    expect(createHash('sha256').update(`${words.join('\n')}\n`).digest('hex')).toBe('2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda');
    for (let i = 0; i < 2048; i += 1) {
      const phrase = Array.from({ length: 12 }, (_, j) => words[(i * 7 + j * 389) % 2048]).join(' ');
      expect([maybeKey(phrase), maybeKeyInProse(phrase)]).toEqual([true, true]);
    }
  });

  it.each<[string, unknown]>([
    ['nothing', undefined], ['a number', 7], ['a short text', 'alice'], ['an address', accounts.ann], ['an address with a digit too few', accounts.ann.slice(1)],
    ['an address with a wrong letter', `${accounts.ann.slice(0, -1)}O`], ['an address of a phone', `0102${KEY}`], ['an address in words', `the account ${accounts.ann}`],
    ['an id with tx:', `tx:${payment.id}`], ['an id with tx: in words', `look up tx:${payment.id} please`], ['an id that is cut', payment.id.slice(0, 20)],
    ['signed bytes', payment.raw], ['signed bytes with 0x', `0x${payment.raw}`], ['signed bytes with a digit too few', payment.raw.slice(1)],
    ['signed bytes on lines', payment.raw.match(/.{1,64}/g).join('\n')], ['signed bytes in pairs', payment.raw.match(/../g).join(' ')],
    ['an address of the web', 'https://explorer.example/account/latest?page=2'],
    ['a sentence', 'Please look up the balance of the account that I told you about in the last message, it is mine.'],
    ['an uuid', '3f2504e0-4f89-11d3-9a0c-0305e82c3301'], ['an amount', '1000000'], ['a date', '2026-12-30T19:07:00Z'],
    ['ordinary fields', { account: accounts.ann, limit: 51, note: 'the newest first' }],
  ])('is not seen in %s', (_, value) => {
    expect(maybeKey(value)).toBe(false);
  });

  it('takes no long time over a long text, and does not fall over a deep one', () => {
    const start = performance.now();
    for (const text of ['ab '.repeat(300_000), 'a'.repeat(1_000_000), 'aB3+'.repeat(300_000), 'word '.repeat(200_000)]) maybeKey(text);
    let deep: unknown = 'x';
    for (let i = 0; i < 20_000; i += 1) deep = [deep];
    maybeKey(deep);
    expect(performance.now() - start).toBeLessThan(500);
  });
});
