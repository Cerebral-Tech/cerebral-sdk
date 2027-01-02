/**
 * Reading the answers of a gateway. A gateway is not trusted, so each answer is
 * held to `CHECKS`, which is generated from the contract, before anything uses
 * it: a field that is missing or of another type is a `bad_answer` that names
 * it. A field that the contract does not name is left out.
 *
 * Internal: the package does not export this module.
 */

import { CerebralError, CerebralErrorCode } from './errors.js';
import { CHECKS, type Transaction as TransactionAnswer } from './gateway.generated.js';
import { isNameForm } from './names.js';
import { transactionId, type TxBody } from './tx.js';
import type { ChainId, Hex } from './types.js';

type Fields = Readonly<Record<string, string>>;
type Union = { readonly by: string; readonly of: Fields };
const SCHEMAS = CHECKS as unknown as Readonly<Record<string, Fields | Union>>;

/** The name of an answer or of a part of one. */
export type AnswerName = keyof typeof CHECKS;

/** What a value of each kind must be, and the words an error has for it. */
const VALUES: Readonly<Record<string, [(value: unknown) => boolean, string]>> = {
  hash: [matches(/^[0-9a-f]{64}$/), '32 bytes of lowercase hex'],
  account: [matches(/^(00[0-9a-f]{64}|01[0-9a-f]{66})$/), 'an account in lowercase hex'],
  amount: [matches(/^(0|[1-9][0-9]{0,38})$/), 'an amount as a decimal string'],
  count: [(value) => Number.isSafeInteger(value) && (value as number) >= 0, 'a whole number from 0 to 2^53 - 1'],
  name: [isNameForm, 'a name of 1 to 32 letters, digits and single hyphens'],
  text: [(value) => typeof value === 'string', 'a string'],
  bool: [(value) => typeof value === 'boolean', 'true or false'],
  null: [(value) => value === null, 'null'],
};

function matches(pattern: RegExp): (value: unknown) => boolean {
  return (value) => typeof value === 'string' && pattern.test(value);
}

const camel = (name: string): string => name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());

/** An answer that does not hold: `reason` is the SDK's name for the check that failed, none for a wrong form. */
export function badAnswer(where: string, what: string, reason?: string): CerebralError {
  return new CerebralError(
    CerebralErrorCode.BadAnswer,
    `The gateway's answer to ${where} does not hold: ${what}. Do not act on it; ask another gateway, or update the SDK if the gateway is newer.`,
    { details: { ...(reason === undefined ? {} : { reason }), detail: what } },
  );
}

/**
 * Read an answer by the name of its schema, with the SDK's own field names.
 *
 * @param where The request, for the error.
 * @throws {CerebralError} `bad_answer`, which names the field and never holds its value.
 */
export function decodeAnswer<T>(name: AnswerName, value: unknown, where: string): T {
  return readNamed(name, value, '', where) as T;
}

function readNamed(name: string, value: unknown, at: string, where: string): unknown {
  const schema = SCHEMAS[name] as Fields | Union;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw wrong(at, 'an object', value, where);
  }
  const sent = value as Record<string, unknown>;
  if (isUnion(schema)) {
    const which = own(sent, schema.by);
    if (typeof which !== 'string') {
      throw wrong(join(at, schema.by), 'a string', which, where);
    }
    return Object.hasOwn(schema.of, which) ? readNamed(schema.of[which] as string, value, at, where) : { [schema.by]: 'unknown', sent };
  }
  const read: Record<string, unknown> = {};
  for (const [field, check] of Object.entries(schema)) {
    const given = own(sent, field);
    if (check.endsWith('~')) {
      // A field that an older gateway leaves out. It is held to its form when it is there.
      if (given !== undefined) {
        read[camel(field)] = readField(check.slice(0, -1), given, join(at, field), where);
      }
      continue;
    }
    read[camel(field)] = readField(check, given, join(at, field), where);
  }
  return read;
}

function readField(check: string, value: unknown, at: string, where: string): unknown {
  if (check.endsWith('?')) {
    return value === null ? null : readField(check.slice(0, -1), value, at, where);
  }
  if (check.endsWith('[]')) {
    if (!Array.isArray(value)) {
      throw wrong(at, 'a list', value, where);
    }
    return value.map((item, index) => readField(check.slice(0, -2), item, `${at}[${index}]`, where));
  }
  if (check.startsWith('=')) {
    if (String(value) !== check.slice(1) || typeof value === 'object') {
      throw wrong(at, check.slice(1), value, where);
    }
    return value;
  }
  const known = VALUES[check];
  if (!known) {
    return readNamed(check, value, at, where);
  }
  if (!known[0](value)) {
    throw wrong(at, known[1], value, where);
  }
  return value;
}

const isUnion = (schema: Fields | Union): schema is Union => typeof (schema as Union).of === 'object';
const own = (value: Record<string, unknown>, field: string): unknown => (Object.hasOwn(value, field) ? value[field] : undefined);
const join = (at: string, field: string): string => (at === '' ? field : `${at}.${field}`);

function wrong(at: string, expected: string, value: unknown, where: string): CerebralError {
  const got = value === undefined ? 'it is missing' : `it is ${value === null ? 'null' : Array.isArray(value) ? 'a list' : `another ${typeof value}`}`;
  return badAnswer(where, at === '' ? `it must be ${expected}` : `'${at}' must be ${expected}, and ${got}`);
}

/** The body, as the codec writes it, of what each kind's `fields` say. */
const BODIES: { [K in Exclude<TransactionAnswer['kind'], 'unknown'>]: (tx: Extract<TransactionAnswer, { kind: K }>) => TxBody } = {
  instant_payment: ({ fields, reference }) => ({ type: 'InstantPayment', to: fields.to, amount: BigInt(fields.amount), reference }),
  refund: ({ fields, reference }) => ({ type: 'Refund', paymentId: fields.paymentId, to: fields.to, amount: BigInt(fields.amount), reference }),
  protected_payment: ({ fields, reference }) => ({
    type: 'ProtectedPayment', to: fields.to, amount: BigInt(fields.amount), windowBlocks: BigInt(fields.windowBlocks), reference,
  }),
  reversal_request: ({ fields, reference }) => ({ type: 'ReversalRequest', paymentId: fields.paymentId, reference }),
  reversal_accept: ({ fields }) => ({ type: 'ReversalAccept', paymentId: fields.paymentId }),
  reversal_refuse: ({ fields, reference }) => ({ type: 'ReversalRefuse', paymentId: fields.paymentId, reference }),
  dispute_resolve: ({ fields, reference }) => ({
    type: 'DisputeResolve', paymentId: fields.paymentId, amountToSender: BigInt(fields.amountToSender), reference,
  }),
  mandate_create: ({ fields, reference }) => ({
    type: 'MandateCreate', payee: fields.payee, capPerPeriod: BigInt(fields.capPerPeriod), periodBlocks: BigInt(fields.periodBlocks),
    termBlocks: BigInt(fields.termBlocks), reference,
  }),
  mandate_collect: ({ fields, reference }) => ({ type: 'MandateCollect', mandateId: fields.mandateId, amount: BigInt(fields.amount), reference }),
  mandate_cancel: ({ fields }) => ({ type: 'MandateCancel', mandateId: fields.mandateId }),
  identity_attest: ({ fields }) => ({
    type: 'IdentityAttest', subject: fields.subject, commitment: fields.commitment, expiresAt: BigInt(fields.expiresAt),
  }),
  // The name has passed its form, which is all that its bytes need. The hash says whether it is the one that was signed.
  name_register: ({ fields }) => ({ type: 'NameRegister', name: hexOfName(fields.name) }),
};

const hexOfName = (name: string): Hex => Array.from(name, (letter) => letter.charCodeAt(0).toString(16)).join('').padEnd(64, '0');

/**
 * The id of the transaction that an answer describes, from its content: the
 * hash of the bytes that its signer signed. An answer whose content was
 * altered gives another id. `undefined` for a kind this SDK does not know.
 */
export function contentId(chainId: ChainId, tx: TransactionAnswer): Hex | undefined {
  if (tx.kind === 'unknown') {
    return undefined;
  }
  const body = (BODIES[tx.kind] as (tx: TransactionAnswer) => TxBody)(tx);
  return transactionId({ chainId, signer: tx.signer, nonce: BigInt(tx.nonce), body });
}
