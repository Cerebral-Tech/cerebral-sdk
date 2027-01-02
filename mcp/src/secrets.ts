/**
 * Whether a value that a tool refused may be a private key, a recovery phrase or
 * a wallet's file, so that the person is told. It only words the refusal: what
 * a tool refuses is neither sent nor repeated, whatever this says.
 *
 * It looks for forms that an address of this chain, an id with `tx:` in front and
 * signed bytes do not have. Other public values do have them, such as a bare id,
 * the hash of a block or an address of another network, so the refusal has the
 * model ask the person.
 */

import { BIP39_WORDS } from './bip39.js';

const KEY_HEX = /(?<![0-9a-z])(?<!tx:)(0x)?([0-9a-f]{64}|[0-9a-f]{128})(?![0-9a-z])/i;
const WHOLE_HEX = /^(0x)?([0-9a-f]{64}|[0-9a-f]{128})$/i;
/** More than any key has. */
const LONG_HEX = /^(0x)?[0-9a-f]{300,}$/i;
/** 32 bytes and more, each apart from the next. */
const PAIRS = /(?<![0-9a-z])([0-9a-f]{2}[\s:,-]{1,3}){31,}[0-9a-f]{2}(?![0-9a-z])/i;
const NAMED = /private[ _]?key|secret[ _]?key|(seed|recovery) phrase|mnemonic|"ciphertext"/i;
const NAMED_FIELD = /^(private_?key|secret_?key|seed|mnemonic|ciphertext)$/i;
/** A run of letters and digits as base64 and base58 have it. */
const RUN = /[A-Za-z0-9+/_-]{32,}/g;
const HEX_ONLY = /^(0x)?[0-9a-f]+$/i;
/** The least words of a recovery phrase. */
const PHRASE_WORDS = 12;
/** How many words in a row may hold them. */
const PHRASE_WITHIN = 16;

/** How much of a text and how many values are looked at. A key that was pasted stands near the beginning. */
const MOST_TEXT = 5_000;
const MOST_VALUES = 200;

/** For a value that a tool refused. Twelve words in a row that have the form of those of a phrase count too, in whatever language. */
export const maybeKey = (value: unknown): boolean => look(value, (text) => hasPhrase(text) || isRow(text));

/** For a question in plain words, in which such a row is common. The words of a phrase count here by the list alone. */
export const maybeKeyInProse = (text: string): boolean => look(text, hasPhrase);

function look(value: unknown, isPhrase: (text: string) => boolean): boolean {
  const left: unknown[] = [value];
  const texts: string[] = [];
  for (let seen = 0; left.length > 0 && seen < MOST_VALUES; seen += 1) {
    const one = left.shift();
    if (typeof one === 'string') {
      texts.push(one.slice(0, MOST_TEXT));
    } else if (one !== null && typeof one === 'object') {
      const names = Array.isArray(one) ? [] : Object.keys(one);
      if (names.some((name) => NAMED_FIELD.test(name))) return true;
      left.push(...names.slice(0, MOST_VALUES), ...Object.values(one).slice(0, MOST_VALUES));
    }
  }
  // Together as well, since a phrase may come as a list of its words.
  return texts.some((text) => looksLikeKey(text) || isPhrase(text)) || isPhrase(texts.join(' ').slice(0, MOST_TEXT));
}

function looksLikeKey(text: string): boolean {
  const joined = text.replace(/[\s:,-]/g, '');
  if (LONG_HEX.test(joined)) {
    return false; // the bytes of a transaction, over lines or in pairs
  }
  return KEY_HEX.test(text) || WHOLE_HEX.test(joined) || PAIRS.test(text) || NAMED.test(text) || (text.match(RUN) ?? []).some(isEncoded);
}

/** Capitals, small letters and digits, with letters that no hexadecimal has: so it is no address with a wrong letter. */
function isEncoded(run: string): boolean {
  return !HEX_ONLY.test(run) && /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run) && (run.match(/[g-z]/gi) ?? []).length >= 4;
}

/** Twelve words of the English list within 16 words in a row, so that a phrase is seen with some others between, and in two halves. The list has words such as `that` and `can`, which stand further apart in a sentence. */
function hasPhrase(text: string): boolean {
  const places = (text.toLowerCase().match(/[a-z]+/g) ?? []).flatMap((word, place) => (BIP39_WORDS.has(word) ? [place] : []));
  return places.some((place, i) => i >= PHRASE_WORDS - 1 && place - (places[i - PHRASE_WORDS + 1] as number) < PHRASE_WITHIN);
}

/** Twelve words in a row of 3 to 8 letters each, which not many sentences have. */
function isRow(text: string): boolean {
  let run = 0;
  return text.split(/[^A-Za-z]+/).some((word) => {
    if (word !== '') run = /^[A-Za-z]{3,8}$/.test(word) ? run + 1 : 0;
    return run >= PHRASE_WORDS;
  });
}
