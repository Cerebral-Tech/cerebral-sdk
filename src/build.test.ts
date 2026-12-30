import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it } from 'vitest';
import {
  buildDisputeResolve,
  buildIdentityAttest,
  buildInstantPayment,
  buildMandateCancel,
  buildMandateCollect,
  buildMandateCreate,
  buildNameRegister,
  buildProtectedPayment,
  buildRefund,
  buildReversalAccept,
  buildReversalRefuse,
  buildReversalRequest,
  checkBeforeSigning,
  type DisputeResolveIntent,
  type MandateCollectIntent,
  type MandateCreateIntent,
  type ProtectedPaymentIntent,
  type ReversalRefuseIntent,
  type ReversalRequestIntent,
} from './build.js';
import { bytesToHex } from './codec.js';
import { CerebralError, CerebralErrorCode } from './errors.js';
import { HashTag, domainHash, utf8Bytes } from './hash.js';
import { measurements, resetMeasurements } from './measure.js';
import { ed25519PublicKey } from './test-helpers.js';
import {
  MADE_REFERENCES,
  ZERO_REFERENCE,
  encodeTransaction,
  randomReference,
  saltedReference,
  type Transaction,
  type TxBody,
} from './tx.js';

const CHAIN = 'd2'.repeat(32);
const FROM = `00${bytesToHex(ed25519PublicKey(new Uint8Array(32).fill(1)))}`;
const TO = `00${bytesToHex(ed25519PublicKey(new Uint8Array(32).fill(2)))}`;
const ID = '5a'.repeat(32);
/** The all-zero key is a point of small order, so no key signs for it. */
const UNSPENDABLE = '00'.repeat(33);
/** A reference by rule PD3, but one that no call of this process made: its salt was handed in. */
const REPRODUCED = saltedReference('11'.repeat(16), 'INV-2026-0001');
/** 'John Smith' and zero bytes. */
const NAME_AS_TEXT = '4a6f686e20536d697468'.padEnd(64, '0');

/** A builder and a good intent of its kind, but for the signer and the nonce. */
interface Kind {
  /** Its calls cast their intent, as plain JavaScript hands over whatever it holds. */
  builder: (chainId: string, intent: never) => Transaction;
  intent: Record<string, unknown>;
}
type Changes = Record<string, unknown>;

/** The kinds that pay, give back and settle. */
const PAYMENTS: Record<string, Kind> = {
  InstantPayment: { builder: buildInstantPayment, intent: { to: TO, amount: '5' } },
  Refund: { builder: buildRefund, intent: { paymentId: ID, to: TO, amount: '5' } },
  ProtectedPayment: { builder: buildProtectedPayment, intent: { to: TO, amount: '5', windowBlocks: 10 } },
  ReversalRequest: { builder: buildReversalRequest, intent: { paymentId: ID } },
  ReversalAccept: { builder: buildReversalAccept, intent: { paymentId: ID } },
  ReversalRefuse: { builder: buildReversalRefuse, intent: { paymentId: ID } },
  DisputeResolve: { builder: buildDisputeResolve, intent: { paymentId: ID, amountToSender: '0' } },
};
/** The kinds of a debit order. */
const MANDATES: Record<string, Kind> = {
  MandateCreate: { builder: buildMandateCreate, intent: { payee: TO, capPerPeriod: '5', periodBlocks: 100, termBlocks: 1000 } },
  MandateCollect: { builder: buildMandateCollect, intent: { mandateId: ID, amount: '5' } },
  MandateCancel: { builder: buildMandateCancel, intent: { mandateId: ID } },
};
const KINDS: Record<string, Kind> = { ...PAYMENTS, ...MANDATES };

/** The kinds whose reference must be all zero. */
const NO_REFERENCE = ['ProtectedPayment', 'ReversalRequest', 'ReversalRefuse', 'DisputeResolve', 'MandateCreate', 'MandateCollect'];

/** Build the good intent of a kind with some of its fields changed. */
function build(kind: string, changed: Changes = {}, chainId = CHAIN): Transaction {
  const { builder, intent } = KINDS[kind] as Kind;
  return builder(chainId, { from: FROM, nonce: 3, ...intent, ...changed } as never);
}

/** The reason of a refusal, its message when it has none, or `built`. */
function answer(work: () => unknown): string {
  try {
    work();
  } catch (error) {
    if (!CerebralError.is(error) || error.code !== CerebralErrorCode.InvalidArgument) {
      throw error;
    }
    return error.details?.reason ?? error.message;
  }
  return 'built';
}

interface Vector {
  name: string;
  type: string;
  fields: { body: Record<string, string>; signer: string; nonce: string; chain_id: string };
  tx_hex: string;
}
const camel = (name: string): string => name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
/** The kind of a vector, by its name: `tx_refund`, `tx_instant_payment_max`. */
const kindOf = ({ name }: Vector): string => camel(name.replace(/^tx|_zero_reference$|_max$/g, ''));
const VECTORS = (
  JSON.parse(readFileSync(new URL('../vectors/node/transactions.json', import.meta.url), 'utf8')) as { vectors: Vector[] }
).vectors.filter((v) => v.type === 'SignedTx');
const vectorsOf = (kinds: Record<string, Kind>): Array<[string, Vector]> =>
  VECTORS.filter((v) => kindOf(v) in kinds).map((v) => [v.name, v]);

/** Hold a builder to a vector's bytes, given the vector's fields as an app hands them over. */
function expectVectorBytes(v: Vector): void {
  // This vector file holds bare Ed25519 keys where an app gives the encoded account.
  const { reference, ...body } = Object.fromEntries(
    Object.entries(v.fields.body).map(([name, value]) => [
      camel(name),
      name.endsWith('_blocks') ? BigInt(value) : ['to', 'payee', 'subject'].includes(name) ? `00${value}` : value,
    ]),
  );
  const kind = kindOf(v);
  const given = { ...body, from: `00${v.fields.signer}`, nonce: BigInt(v.fields.nonce) };
  if (NO_REFERENCE.includes(kind)) {
    // The reference is the last field of its kind, and the node has since come to refuse one here that is not all zero.
    expect(bytesToHex(encodeTransaction(build(kind, given, v.fields.chain_id)))).toBe(v.tx_hex.slice(0, -64) + ZERO_REFERENCE);
    expect(answer(() => build(kind, { ...given, reference }, v.fields.chain_id))).toBe(
      reference === ZERO_REFERENCE ? 'built' : 'reference_not_zero',
    );
    return;
  }
  // The vector's reference stands in for one that this process made.
  MADE_REFERENCES.add(reference as string);
  expect(bytesToHex(encodeTransaction(build(kind, { ...given, reference }, v.fields.chain_id)))).toBe(v.tx_hex);
  MADE_REFERENCES.delete(reference as string);
}

/** The fields every kind shares: hex in lower case with no prefix, and each value out of its form refused by its name. */
function expectSharedFields(kind: string): void {
  const nonce = 2n ** 64n - 1n;
  expect(build(kind, { from: `0x${FROM.toUpperCase()}`, nonce }, CHAIN.toUpperCase())).toMatchObject({ chainId: CHAIN, signer: FROM, nonce });
  expect(build(kind).body.type).toBe(kind);
  expect(answer(() => build(kind, {}, 'd2'.repeat(31)))).toMatch(/^chainId must be a 32-byte/);
  expect(answer(() => build(kind, {}, '00'.repeat(32)))).toMatch(/^chainId is all zero/);
  expect(answer(() => build(kind, { from: FROM.slice(2) }))).toMatch(/^from is a bare 32-byte key.*put 00 in front/);
  expectCount(kind, 'nonce');
}

/** A nonce or a count of blocks: a number or a bigint up to the u64 maximum, and any other refused by its name. */
function expectCount(kind: string, field: string): void {
  const got = (value: unknown): unknown => {
    const tx = build(kind, { [field]: value });
    return { nonce: tx.nonce, ...tx.body }[field as 'nonce'];
  };
  expect([got(7), got(2 ** 53 - 1), got(2n ** 64n - 1n)]).toEqual([7n, 2n ** 53n - 1n, 2n ** 64n - 1n]);
  for (const value of [2 ** 53, 1.5, -1, Number.NaN, 2n ** 64n, -1n, '7', undefined]) {
    expect(answer(() => got(value))).toMatch(new RegExp(`^${field} must be an integer from 0 to 18446744073709551615; pass one above 2\\^53`));
  }
}

/** An amount: a decimal string up to the u128 maximum, and any other refused by its name. */
function expectAmount(kind: string, field: string): void {
  const max = 2n ** 128n - 1n;
  expect(build(kind, { [field]: max.toString() }).body).toMatchObject({ [field]: max });
  expect(build(kind, { [field]: '007' }).body).toMatchObject({ [field]: 7n });
  expect(answer(() => build(kind, { [field]: (max + 1n).toString() }))).toBe(`${field} exceeds its maximum of ${max}.`);
  for (const value of ['-1', '1.5', '1/2', '1:2', '1e3', '0x5', ' 5', '', 5, 5n, undefined]) {
    expect(answer(() => build(kind, { [field]: value }))).toMatch(new RegExp(`^${field} must be a non-negative decimal`));
  }
}

/** A transaction id: 32 bytes of hex, and any other refused by its name. */
function expectHex32(kind: string, field: string): void {
  expect(build(kind, { [field]: `0x${ID.toUpperCase()}` }).body).toMatchObject({ [field]: ID });
  for (const value of ['5a'.repeat(31), '5a'.repeat(33), 'zz'.repeat(32), 7, undefined]) {
    expect(answer(() => build(kind, { [field]: value }))).toMatch(new RegExp(`^${field} must `));
  }
}

/** An account: its scheme byte and its key in hex, and any other refused by its name. */
function expectAccount(kind: string, field: string): void {
  expect(build(kind, { [field]: `0x${TO.toUpperCase()}` }).body).toMatchObject({ [field]: TO });
  for (const value of [`00${'5a'.repeat(30)}`, `00${'5a'.repeat(33)}`, `01${'5a'.repeat(32)}`, `02${'5a'.repeat(32)}`, 'zz'.repeat(33), 7, undefined]) {
    expect(answer(() => build(kind, { [field]: value }))).toMatch(new RegExp(`^${field} (must|has) `));
  }
  expect(answer(() => build(kind, { [field]: TO.slice(2) }))).toMatch(new RegExp(`^${field} is a bare 32-byte key.*put 00 in front`));
}

/** A reference that must be all zero: none is needed, and any other is refused, before the `faults` of the kind's other rules. */
function expectNoReference(kind: string, faults: Changes): void {
  for (const reference of [REPRODUCED, randomReference(), NAME_AS_TEXT]) {
    expect(answer(() => build(kind, { reference, ...faults }))).toBe('reference_not_zero');
    expect(() => build(kind, { reference })).toThrowError(/^reference must be left out, or all zero: [^0-9]*$/);
  }
  for (const reference of ['00'.repeat(31), '00'.repeat(33), 'John Smith', null]) {
    expect(answer(() => build(kind, { reference }))).toMatch(/^reference must be a /);
  }
  expect(build(kind, { reference: `0x${ZERO_REFERENCE}` }).body).toMatchObject({ reference: ZERO_REFERENCE });
  expect(build(kind).body).toMatchObject({ reference: ZERO_REFERENCE });
}

/** Hold a refusal to the node's reason, and its message to the field at fault and the rule. */
function expectRefusal(kind: string, changed: Changes, reason: string, field: string, rule: string): void {
  expect(answer(() => build(kind, changed))).toBe(reason);
  expect(() => build(kind, changed)).toThrowError(new RegExp(`^${field} must be .* \\(ADR-011 rule ${rule}\\)\\.$`));
}

describe('builders of payments, refunds, reversals and disputes', () => {
  it.each(vectorsOf(PAYMENTS))("gives the bytes of the node's vector %s", (_, v) => expectVectorBytes(v));

  it.each([
    ['ip1', 'InstantPayment', { amount: '0' }, 'zero_amount', 'amount', 'IP1'],
    ['ip2', 'InstantPayment', { to: FROM }, 'self_payment', 'to', 'IP2'],
    ['ip1_ip2', 'InstantPayment', { amount: '0', to: FROM }, 'zero_amount', 'amount', 'IP1'],
    ['rf1_ip1', 'Refund', { amount: '0' }, 'zero_amount', 'amount', 'IP1'],
    ['rf1_ip2', 'Refund', { to: FROM }, 'self_payment', 'to', 'IP2'],
    ['rf1_ip1_ip2', 'Refund', { amount: '0', to: FROM }, 'zero_amount', 'amount', 'IP1'],
    ['pp1', 'ProtectedPayment', { amount: '0' }, 'zero_amount', 'amount', 'PP1'],
    ['pp2', 'ProtectedPayment', { to: FROM }, 'self_payment', 'to', 'PP2'],
    ['pp4', 'ProtectedPayment', { windowBlocks: 0 }, 'window_out_of_range', 'windowBlocks', 'PP4'],
    ['pp1_pp2_pp4', 'ProtectedPayment', { amount: '0', to: FROM, windowBlocks: 0 }, 'zero_amount', 'amount', 'PP1'],
    ['pp2_pp4', 'ProtectedPayment', { to: FROM, windowBlocks: 0 }, 'self_payment', 'to', 'PP2'],
  ])("%s_%s of %o is refused as %s, the first of its faults in the node's order", (_, kind, changed, reason, field, rule) => {
    expectRefusal(kind, changed, reason, field, rule);
  });

  it.each([
    ['ip1', 'InstantPayment', { amount: '1' }],
    ['rf1_ip1', 'Refund', { amount: '1' }],
    ['pp1_pp4', 'ProtectedPayment', { amount: '1', windowBlocks: 1 }],
    ['dr4', 'DisputeResolve', { amountToSender: '0' }],
  ])('%s_%s of %o is built, the least the rule allows', (_, kind, changed) => {
    expect(answer(() => build(kind, changed))).toBe('built');
  });

  it.each(NO_REFERENCE.filter((kind) => kind in PAYMENTS))('a %s carries no reference, and refuses one', (kind) => {
    expectTypeOf<(ProtectedPaymentIntent | ReversalRequestIntent | ReversalRefuseIntent | DisputeResolveIntent)['reference']>().toEqualTypeOf<undefined>();
    expectNoReference(kind, { amount: '0', to: FROM, windowBlocks: 0 });
  });

  it.each(['InstantPayment', 'Refund'])('pd3_a %s carries a reference that this process made, or none', (kind) => {
    for (const reference of [randomReference(), saltedReference('INV-2026-0042').reference]) {
      expect(build(kind, { reference }).body).toMatchObject({ reference });
      expect(build(kind, { reference: `0x${reference.toUpperCase()}` }).body).toMatchObject({ reference });
    }
    expect(build(kind, { reference: ZERO_REFERENCE }).body).toMatchObject({ reference: ZERO_REFERENCE });
    expect(build(kind).body).toMatchObject({ reference: ZERO_REFERENCE });
  });

  it.each(['InstantPayment', 'Refund'])('pd1_pd3_h4_a %s refuses any other reference, and never repeats it', (kind) => {
    // An unsalted hash of an identity number looks like any other 32 bytes.
    const unsalted = bytesToHex(domainHash(HashTag.Reference, utf8Bytes('8001015009087')));
    for (const [reference, reason] of [
      [unsalted, /^reference_not_made$/],
      [REPRODUCED, /^reference_not_made$/],
      [NAME_AS_TEXT, /^not_opaque$/],
      ['00'.repeat(31), /^reference must be a /],
      ['John Smith', /^reference must be a /],
      [null, /^reference must be a /],
    ] as const) {
      expect(answer(() => build(kind, { reference }))).toMatch(reason);
      expect(() => build(kind, { reference })).toThrowError(/^reference /);
      expect(() => build(kind, { reference })).not.toThrowError(new RegExp(String(reference)));
    }
  });

  it.each(['InstantPayment', 'Refund', 'ProtectedPayment'])("a %s to a receiver no key can sign for is refused, after the node's rules", (kind) => {
    expect(answer(() => build(kind, { to: UNSPENDABLE }))).toBe('small_order');
    expect(() => build(kind, { to: UNSPENDABLE })).toThrowError(/^to /);
    expect(answer(() => build(kind, { to: UNSPENDABLE, amount: '0' }))).toBe('zero_amount');
    expect(answer(() => build('ProtectedPayment', { to: UNSPENDABLE, windowBlocks: 0 }))).toBe('window_out_of_range');
  });

  it.each(Object.keys(PAYMENTS))('a %s holds the fields every kind shares, each in its form', expectSharedFields);

  it.each([
    ['InstantPayment', 'amount'],
    ['Refund', 'amount'],
    ['ProtectedPayment', 'amount'],
    ['DisputeResolve', 'amountToSender'],
  ])('a %s takes %s as a decimal string', expectAmount);

  it('a ProtectedPayment takes windowBlocks as a count', () => expectCount('ProtectedPayment', 'windowBlocks'));

  it.each([
    ['InstantPayment', 'to'],
    ['Refund', 'to'],
    ['ProtectedPayment', 'to'],
  ])('a %s takes %s as an encoded account', expectAccount);

  it.each([
    ['Refund', 'paymentId'],
    ['ReversalRequest', 'paymentId'],
    ['ReversalAccept', 'paymentId'],
    ['ReversalRefuse', 'paymentId'],
    ['DisputeResolve', 'paymentId'],
  ])('a %s takes %s as 32 bytes of hex', expectHex32);

  it('h8_an error names the field and its rule, never the value, which may be what a user typed', () => {
    for (const [kind, changed, value] of [
      ['InstantPayment', { amount: '12a5' }, '12a5'],
      ['InstantPayment', { amount: '340282366920938463463374607431768211456' }, '340282366920938463463374607431768211456'],
      ['InstantPayment', { nonce: -7231 }, '7231'],
      ['InstantPayment', { nonce: 18446744073709551625n }, '18446744073709551625'],
      ['ProtectedPayment', { windowBlocks: 4.75 }, '4.75'],
      ['Refund', { paymentId: 'John Smith' }, 'John'],
    ] as const) {
      expect(answer(() => build(kind, changed))).toMatch(/ must | exceeds /);
      expect(answer(() => build(kind, changed))).not.toContain(value);
    }
  });

  it('g4_each call is counted once under builder, by its reason when it is refused', () => {
    resetMeasurements();
    build('InstantPayment');
    build('ReversalAccept');
    for (const changed of [{ to: FROM }, { amount: '0' }, { amount: '12a5' }, { reference: REPRODUCED }]) {
      answer(() => build('InstantPayment', changed));
    }
    expect(measurements()).toEqual({
      'builder:invalid_argument': 1,
      'builder:ok': 2,
      'builder:reference_not_made': 1,
      'builder:self_payment': 1,
      'builder:zero_amount': 1,
    });
  });
});

describe('builders of debit orders', () => {
  it.each(vectorsOf(MANDATES))("gives the bytes of the node's vector %s", (_, v) => expectVectorBytes(v));

  it("covers with the payments' every kind of the node's vectors, so every kind a network can enable", () => {
    expect([...new Set(VECTORS.map(kindOf))].sort()).toEqual(Object.keys(KINDS).sort());
    expect(answer(() => build('MandateCancel'))).toBe('built');
  });

  it.each([
    ['mc1', 'MandateCreate', { payee: FROM }, 'self_mandate', 'payee', 'MC1'],
    ['mc2', 'MandateCreate', { capPerPeriod: '0' }, 'zero_amount', 'capPerPeriod', 'MC2'],
    ['mc3', 'MandateCreate', { periodBlocks: 0 }, 'period_out_of_range', 'periodBlocks', 'MC3'],
    ['mc4', 'MandateCreate', { termBlocks: 0 }, 'term_out_of_range', 'termBlocks', 'MC4'],
    ['mc1_mc2_mc3_mc4', 'MandateCreate', { payee: FROM, capPerPeriod: '0', periodBlocks: 0, termBlocks: 0 }, 'self_mandate', 'payee', 'MC1'],
    ['mc2_mc3_mc4', 'MandateCreate', { capPerPeriod: '0', periodBlocks: 0, termBlocks: 0 }, 'zero_amount', 'capPerPeriod', 'MC2'],
    ['mc3_mc4', 'MandateCreate', { periodBlocks: 0, termBlocks: 0 }, 'period_out_of_range', 'periodBlocks', 'MC3'],
    ['ml3', 'MandateCollect', { amount: '0' }, 'zero_amount', 'amount', 'ML3'],
  ])("%s_%s of %o is refused as %s, the first of its faults in the node's order", (_, kind, changed, reason, field, rule) => {
    expectRefusal(kind, changed, reason, field, rule);
  });

  it.each([
    ['mc2_mc3_mc4', 'MandateCreate', { capPerPeriod: '1', periodBlocks: 1, termBlocks: 1 }],
    ['ml3', 'MandateCollect', { amount: '1' }],
  ])('%s_%s of %o is built, the least the rule allows', (_, kind, changed) => {
    expect(answer(() => build(kind, changed))).toBe('built');
  });

  it.each(NO_REFERENCE.filter((kind) => kind in MANDATES))('a %s carries no reference, and refuses one', (kind) => {
    expectTypeOf<(MandateCreateIntent | MandateCollectIntent)['reference']>().toEqualTypeOf<undefined>();
    expectNoReference(kind, { payee: FROM, capPerPeriod: '0', amount: '0' });
  });

  it("a MandateCreate for a payee no key can sign for is refused, after the node's rules", () => {
    expect(answer(() => build('MandateCreate', { payee: UNSPENDABLE }))).toBe('small_order');
    expect(() => build('MandateCreate', { payee: UNSPENDABLE })).toThrowError(/^payee /);
    expect(answer(() => build('MandateCreate', { payee: UNSPENDABLE, termBlocks: 0 }))).toBe('term_out_of_range');
  });

  it.each(Object.keys(MANDATES))('a %s holds the fields every kind shares, each in its form', expectSharedFields);

  it.each([
    ['MandateCreate', 'capPerPeriod'],
    ['MandateCollect', 'amount'],
  ])('a %s takes %s as a decimal string', expectAmount);

  it.each([
    ['MandateCreate', 'periodBlocks'],
    ['MandateCreate', 'termBlocks'],
  ])('a %s takes %s as a count', expectCount);

  it('a MandateCreate takes payee as an encoded account', () => expectAccount('MandateCreate', 'payee'));

  it.each([
    ['MandateCollect', 'mandateId'],
    ['MandateCancel', 'mandateId'],
  ])('a %s takes %s as 32 bytes of hex', expectHex32);
});

describe('the reserved kinds', () => {
  it.each([
    ['IdentityAttest', buildIdentityAttest, { subject: TO, commitment: REPRODUCED, expiresAt: 9 }],
    ['NameRegister', buildNameRegister, { name: 'john-smith' }],
  ] as Array<[string, Kind['builder'], Changes]>)(
    'g3_h4_the builder of %s refuses every call, as every network refuses the kind, and repeats no value',
    (kind, builder, intent) => {
      const call = (changed: Changes = {}): Transaction => builder(CHAIN, { from: FROM, nonce: 3, ...intent, ...changed } as never);
      expect(answer(call)).toBe('kind_not_enabled');
      expect(call).toThrowError(new RegExp(`^${kind} is reserved`));
      expect(call).not.toThrowError(new RegExp(`john|${REPRODUCED}`));
      expect(answer(() => call({ nonce: -1 }))).toMatch(/^nonce must be /);
    },
  );
});

describe('the check before signing, of a transaction however it was made', () => {
  /** A transaction with some fields of its body written by hand. */
  const byHand = (kind: string, changed: Changes): Transaction => {
    const tx = build(kind);
    return { ...tx, body: { ...tx.body, ...changed } as TxBody };
  };

  it.each(Object.keys(KINDS))('passes the %s its builder makes', (kind) => {
    expect(checkBeforeSigning(build(kind))).toBeUndefined();
  });

  it.each([
    ['InstantPayment', 'to'],
    ['Refund', 'to'],
    ['ProtectedPayment', 'to'],
    ['MandateCreate', 'payee'],
  ])('refuses a %s whose %s no key can sign for', (kind, field) => {
    const tx = byHand(kind, { [field]: UNSPENDABLE });
    expect(answer(() => checkBeforeSigning(tx))).toBe('small_order');
    expect(() => checkBeforeSigning(tx)).toThrowError(new RegExp(`^${field} `));
  });

  it.each(NO_REFERENCE)('refuses a %s that carries a reference', (kind) => {
    expect(answer(() => checkBeforeSigning(byHand(kind, { reference: REPRODUCED })))).toBe('reference_not_zero');
  });

  it.each(['InstantPayment', 'Refund'])('pd3_refuses a %s whose reference is text, and passes one another process may have made', (kind) => {
    expect(answer(() => checkBeforeSigning(byHand(kind, { reference: NAME_AS_TEXT })))).toBe('not_opaque');
    expect(answer(() => checkBeforeSigning(byHand(kind, { reference: REPRODUCED })))).toBe('built');
  });

  it.each([
    ['IdentityAttest', { type: 'IdentityAttest', subject: TO, commitment: REPRODUCED, expiresAt: 9n }],
    ['NameRegister', { type: 'NameRegister', name: '61'.repeat(32) }],
  ] as Array<[string, TxBody]>)('g3_h4_refuses a %s, as its builder does', (_, body) => {
    expect(answer(() => checkBeforeSigning({ ...build('InstantPayment'), body }))).toBe('kind_not_enabled');
  });

  it('refuses a kind it does not know, without repeating its name', () => {
    const tx = { ...build('InstantPayment'), body: { type: 'JohnSmith' } as unknown as TxBody };
    expect(answer(() => checkBeforeSigning(tx))).toMatch(/^body\.type must name a transaction kind/);
    expect(() => checkBeforeSigning(tx)).not.toThrowError(/John/);
  });
});
