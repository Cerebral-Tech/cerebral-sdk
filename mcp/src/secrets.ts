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
/** A word of a recovery phrase has 3 to 8 letters, and a phrase 12 words or more. Not many sentences have that many with no shorter one among them. */
const PHRASE_WORDS = 12;
/** Words of sentences that the list of recovery phrases (BIP-39, English) does not have. */
const NO_PHRASE_WORD = /^(the|and|for|from|with|which|were|was|are|has|does|did|its|been|these|those)$/i;

/** How much of a text and how many values are looked at. A key that was pasted stands near the beginning. */
const MOST_TEXT = 5_000;
const MOST_VALUES = 200;

export function maybeKey(value: unknown): boolean {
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
  return texts.some(looksLikeKey) || isPhrase(texts.join(' ').slice(0, MOST_TEXT));
}

function looksLikeKey(text: string): boolean {
  const joined = text.replace(/[\s:,-]/g, '');
  if (LONG_HEX.test(joined)) {
    return false; // the bytes of a transaction, over lines or in pairs
  }
  return KEY_HEX.test(text) || WHOLE_HEX.test(joined) || PAIRS.test(text) || NAMED.test(text) || (text.match(RUN) ?? []).some(isEncoded) || isPhrase(text);
}

/** Capitals, small letters and digits, with letters that no hexadecimal has: so it is no address with a wrong letter. */
function isEncoded(run: string): boolean {
  return !HEX_ONLY.test(run) && /[A-Z]/.test(run) && /[a-z]/.test(run) && /[0-9]/.test(run) && (run.match(/[g-z]/gi) ?? []).length >= 4;
}

function isPhrase(text: string): boolean {
  let run = 0;
  return text.split(/[^A-Za-z]+/).some((word) => {
    if (word !== '') run = /^[A-Za-z]{3,8}$/.test(word) && !NO_PHRASE_WORD.test(word) ? run + 1 : 0;
    return run >= PHRASE_WORDS;
  });
}
