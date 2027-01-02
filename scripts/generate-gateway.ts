/**
 * Write src/gateway.generated.ts from the gateway's OpenAPI document: a type
 * for each answer with the document's own words, what `src/answers.ts` checks
 * in each, and the lists of reasons.
 *
 * Usage: node scripts/generate-gateway.ts <openapi.json> <cerebral-node commit>
 *
 * It reads the few forms of JSON Schema that the document uses and stops at
 * any other, so a new form is noticed and never passed over.
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

type Json = Record<string, any>;
/** A field's TypeScript type and its check, as `src/answers.ts` reads it. */
type Field = [ts: string, check: string];

/** The named schemas that are one value. */
const VALUES: Record<string, Field> = {
  Hash: ['Hex', 'hash'],
  ZeroReference: ['Hex', 'hash'],
  Account: ['Address', 'account'],
  AccountAsSent: ['Address', 'account'],
  Amount: ['Balance', 'amount'],
  Count: ['number', 'count'],
  Height: ['number', 'count'],
  Milliseconds: ['number', 'count'],
  KindTag: ['number', 'count'],
  IdCursor: ['string | null', 'text?'],
  PositionCursor: ['string | null', 'text?'],
};

/** The one form of text that the document writes as a pattern: a name of an account. */
const NAME_PATTERN = '^[a-z](-?[a-z0-9]){0,31}$';

/**
 * Fields that a newer node gives and an older one lacks, with nothing else to
 * tell them by. Each is read when it is there, whether or not the document
 * names it yet, so that one version of the SDK serves both. An entry gives the
 * field's comment, and its type and check where the document has not always
 * named it. Those of a union are of each of its members.
 */
const WHERE_GIVEN: Record<string, Record<string, [...Field, comment: string] | string>> = {
  BlockEvent: { parent: ['Hex', 'hash', 'Hash of the block before it. An older gateway leaves it out.'] },
  AccountState: { name: 'The name that the account took, or null for none. Show it beside the account and never in its place: whoever took it first has it. An older gateway leaves it out.' },
  Transaction: { names: 'The names that its signer and the account in its fields have now. An account with none is not listed. Show each beside its account and never in its place. An older gateway leaves it out.' },
  History: { names: 'The names of the account and of those in its settlements, disputes and ended mandates. An account with none is not listed. Show each beside its account and never in its place. An older gateway leaves it out.' },
};

const camel = (name: string): string => name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
const pascal = (name: string): string => camel(`_${name}`);
const refName = (schema: Json): string => String(schema['$ref']).replace('#/components/schemas/', '');
const comment = (text: string | undefined, indent = ''): string => (text ? `${indent}/** ${text} */\n` : '');
const consts = (options: Json[]): string[] => options.map((option) => option['const']);
const words = (values: string[]): string => `${values.map((value) => `'${value}'`).join(' | ')} | OtherText`;
const orNull = ([ts, check]: Field): Field => (check.endsWith('?') ? [ts, check] : [`${ts} | null`, `${check}?`]);
const list = (values: string[]): string => `[\n${values.map((value) => `  '${value}',\n`).join('')}] as const`;

/** The types and the checks of the document's answers, each made once and in the order it is first met. */
class Module {
  readonly types = new Map<string, string>();
  readonly checks = new Map<string, Json>();
  private readonly schemas: Json;

  constructor(schemas: Json) {
    this.schemas = schemas;
  }

  /** Add a schema of the document, and what it holds. */
  add(name: string): void {
    if (this.types.has(name) || this.checks.has(name)) return;
    const schema = this.schemas[name];
    if (schema.properties && schema.oneOf) {
      this.addKinds(name, schema);
    } else if (schema.oneOf) {
      this.addUnion(name, schema.oneOf.map(refName), 'type', schema.description);
    } else if (schema.properties) {
      this.addObject(name, schema);
    } else if (schema.enum) {
      this.types.set(name, `${comment(schema.description)}export type ${name} = ${words(schema.enum)};\n`);
    } else {
      throw new Error(`${name}: a schema this generator does not read`);
    }
  }

  /** Add a union told apart by the field `by`. An item this SDK does not know comes as `unknown`. */
  addUnion(name: string, members: string[], by: string, description?: string): void {
    const of: Record<string, string> = {};
    for (const member of members) {
      this.add(member);
      of[(this.checks.get(member) as Json)[by].slice(1)] = member;
    }
    this.checks.set(name, { by, of });
    this.types.set(name, `${comment(description)}export type ${name} = ${members.join(' | ')} | Unknown<'${by}'>;\n`);
  }

  /** Add an object whose `oneOf` says how some fields differ by its kind, as a union with a member for each. */
  private addKinds(name: string, schema: Json): void {
    const members = schema.oneOf.map((option: Json) => {
      const member = `${pascal(option.properties.kind.const)}${name}`;
      const properties = Object.fromEntries(
        Object.entries<Json>(schema.properties).map(([property, common]) => {
          const own = option.properties[property];
          return [property, own ? { ...own, description: common.description } : common];
        }),
      );
      this.addObject(member, { description: option.description, required: schema.required, properties }, name);
      return member;
    });
    this.addUnion(name, members, 'kind', schema.description);
  }

  /** `of` is the union that it is a member of. */
  private addObject(name: string, schema: Json, of = name): void {
    const check: Record<string, string> = {};
    this.checks.set(name, check);
    const given = WHERE_GIVEN[of] ?? {};
    const lines = Object.entries<Json>(schema.properties).filter(([property]) => !(property in given)).map(([property, inner]) => {
      if (!schema.required.includes(property)) {
        throw new Error(`${name}.${property}: a field that is not required, which this generator does not read`);
      }
      const [ts, how] = this.field(inner, `${name}${pascal(property)}`);
      check[property] = how;
      return `${comment(inner.description, '  ')}  ${camel(property)}: ${ts};\n`;
    });
    for (const [property, entry] of Object.entries(given)) {
      const inner = schema.properties[property];
      if (typeof entry === 'string' && !inner) {
        throw new Error(`${name}.${property}: WHERE_GIVEN has no type for it, and the document does not name it`);
      }
      const [ts, how, words] = typeof entry === 'string' ? ([...this.field(inner, `${name}${pascal(property)}`), entry] as const) : entry;
      lines.push(`${comment(words, '  ')}  ${camel(property)}?: ${ts};\n`);
      check[property] = `${how}~`;
    }
    this.types.set(name, `${comment(schema.description)}export interface ${name} {\n${lines.join('')}}\n`);
  }

  /** A field. `name` is what a type of its own would be called. */
  private field(schema: Json, name: string): Field {
    if (schema.$ref) {
      const ref = refName(schema);
      const value = VALUES[ref];
      if (value) return value;
      this.add(ref);
      return [ref, this.checks.has(ref) ? ref : 'text'];
    }
    if ('const' in schema) {
      return [typeof schema.const === 'string' ? `'${schema.const}'` : String(schema.const), `=${schema.const}`];
    }
    const options: Json[] = schema.anyOf ?? schema.oneOf ?? [];
    const present = options.filter((option) => option.type !== 'null');
    if (present.length > 0 && present.every((option) => 'const' in option)) {
      const found: Field = [words(consts(present)), 'text'];
      return present.length === options.length ? found : orNull(found);
    }
    if (present.length === 1 && options.length === 2) {
      return orNull(this.field(present[0] as Json, name));
    }
    if (present.length > 1 && present.every((option) => option.$ref)) {
      this.addUnion(name, present.map(refName), 'type');
      return [name, name];
    }
    if (schema.type === 'array') {
      const [ts, check] = this.field(schema.items, name.replace(/s$/, ''));
      return [`${ts}[]`, `${check}[]`];
    }
    if (schema.enum) return [words(schema.enum), 'text'];
    if (schema.type === 'null') return ['null', 'null'];
    if (schema.type === 'string') return ['string', schema.pattern === NAME_PATTERN ? 'name' : 'text'];
    if (schema.type === 'boolean') return ['boolean', 'bool'];
    throw new Error(`${name}: a form this generator does not read: ${JSON.stringify(schema).slice(0, 200)}`);
  }
}

/** The text of the module for the document as `commit` holds it. */
export function generate(document: Json, commit: string): string {
  const { schemas, parameters } = document.components;
  const module = new Module(schemas);
  for (const [path, methods] of Object.entries<Json>(document.paths)) {
    if (path === '/rpc') continue; // it repeats what the other routes serve
    for (const operation of Object.values<Json>(methods)) {
      for (const [status, response] of Object.entries<Json>(operation.responses)) {
        if (!status.startsWith('2')) continue;
        for (const [media, content] of Object.entries<Json>(response.content)) {
          if (media === 'application/json') {
            module.add(refName(content.schema));
          } else {
            module.addUnion('StreamEvent', Object.values<Json>(content['x-events']).map(refName), 'type', 'One event of the stream.');
          }
        }
      }
    }
  }
  return `// Generated by scripts/refresh-contract.sh from docs/openapi.json of cerebral-node ${commit}.
// Do not edit: run the script.

import type { Address, Balance, Hex } from './types.js';

/** Text that this version of the SDK does not know. A type that ends in it takes any text and still offers the known words. */
export type OtherText = string & Record<never, never>;

/** An item that this version of the SDK does not know, told by \`unknown\` in its field \`By\`. */
export type Unknown<By extends string> = { readonly [field in By]: 'unknown' } & {
  /** The item as the gateway sent it, by the gateway's own field names. */
  readonly sent: Readonly<Record<string, unknown>>;
};

${[...module.types.values()].join('\n')}
/** The cerebral-node commit the document was taken from. */
export const CONTRACT_SOURCE = '${commit}';

/** The interface version this SDK speaks, \`protocol_version\` in the chain status. */
export const INTERFACE_VERSION = ${Number(document.info.version)};

/** How many requests a second a gateway takes from one address, by its defaults. */
export const REQUESTS_PER_SECOND = ${document['x-limits'].find(({ id }: Json) => id === 'gateway.rate_per_sec').value};

/** How far above an account's next nonce a node still takes a transaction, by its defaults. It holds none that is further. */
export const MAX_NONCES_AHEAD = ${document['x-limits'].find(({ id }: Json) => id === 'pool.max_nonce_ahead').value};

/** The most items of one page. */
export const MAX_PAGE_ITEMS = ${parameters.Limit.schema.maximum};

/** Every reason of a refusal. */
export const REASONS = ${list(consts(schemas.Reason.oneOf))};

/** The reasons for which the network does not take a transaction. */
export const SUBMIT_REASONS = ${list(schemas.SubmitReason.enum)};

/** What each answer must hold, by the gateway's own field names. \`src/answers.ts\` reads it. */
export const CHECKS = ${JSON.stringify(Object.fromEntries(module.checks), null, 2)} as const;
`;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [file, commit] = process.argv.slice(2);
  if (file === undefined || commit === undefined) {
    console.error('usage: node scripts/generate-gateway.ts <openapi.json> <cerebral-node commit>');
    process.exit(2);
  }
  process.stdout.write(generate(JSON.parse(readFileSync(file, 'utf8')), commit));
}
