/**
 * The part of JSON Schema that the tools use, and the check of a value against
 * it. A tool advertises the same schema that its input and its output are held
 * to here, so the two cannot drift apart.
 *
 * A fault never repeats a value or a name that the schema does not have: either
 * may be a secret that was pasted in the wrong place, or text of a stranger.
 */

export interface TextSchema {
  type: 'string' | readonly ['string', 'null'];
  description?: string;
  pattern?: string;
  enum?: readonly string[];
  minLength?: number;
  maxLength?: number;
}
export interface NumberSchema {
  type: 'integer' | readonly ['integer', 'null'];
  description?: string;
  minimum: number;
  maximum: number;
}
export interface TruthSchema {
  type: 'boolean' | readonly ['boolean', 'null'];
  description?: string;
}
export interface ListSchema {
  type: 'array';
  description?: string;
  maxItems: number;
  items: Schema;
}
export interface ObjectSchema {
  type: 'object';
  description?: string;
  properties: Readonly<Record<string, Schema>>;
  required: readonly string[];
  additionalProperties: false;
}
export type Schema = TextSchema | NumberSchema | TruthSchema | ListSchema | ObjectSchema;

/** What is wrong with a value, in words that begin with the field, or undefined when it holds. */
export function fault(schema: Schema, value: unknown, at = ''): string | undefined {
  const wrong = (what: string): string => `${at === '' ? 'the whole' : at} ${what}`;
  if (typeof schema.type !== 'string' && value === null) {
    return 'enum' in schema && schema.enum ? wrong('is not one of its words') : undefined; // as in JSON Schema, whose list then lacks null
  }
  if (isNumber(schema)) {
    return Number.isSafeInteger(value) && (value as number) >= schema.minimum && (value as number) <= schema.maximum
      ? undefined
      : wrong(`must be a whole number from ${schema.minimum} to ${schema.maximum}`);
  }
  switch (schema.type) {
    case 'object':
      return objectFault(schema, value, at, wrong);
    case 'array': {
      if (!Array.isArray(value)) return wrong('must be a list');
      if (value.length > schema.maxItems) return wrong(`must have at most ${schema.maxItems} items`);
      return first(value, (item, index) => fault(schema.items, item, `${at}[${index}]`));
    }
    default:
      return isText(schema) ? textFault(schema, value, wrong) : typeof value === 'boolean' ? undefined : wrong('must be true or false');
  }
}

const isNumber = (schema: Schema): schema is NumberSchema => [schema.type].flat()[0] === 'integer';
const isText = (schema: TextSchema | TruthSchema): schema is TextSchema => [schema.type].flat()[0] === 'string';

function first<T>(items: readonly T[], look: (item: T, index: number) => string | undefined): string | undefined {
  for (const [index, item] of items.entries()) {
    const found = look(item, index);
    if (found !== undefined) return found;
  }
  return undefined;
}

function objectFault(schema: ObjectSchema, value: unknown, at: string, wrong: (what: string) => string): string | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return wrong('must be an object');
  const given = value as Record<string, unknown>;
  if (!Object.keys(given).every((name) => Object.hasOwn(schema.properties, name))) {
    return wrong(`has a field that is not one of: ${Object.keys(schema.properties).join(', ') || '(it takes none)'}`);
  }
  return first(Object.entries(schema.properties), ([name, inner]) => {
    const where = at === '' ? name : `${at}.${name}`;
    if (Object.hasOwn(given, name)) return fault(inner, given[name], where);
    return schema.required.includes(name) ? `${where} is missing` : undefined;
  });
}

function textFault(schema: TextSchema, value: unknown, wrong: (what: string) => string): string | undefined {
  if (typeof value !== 'string') return wrong('must be a string');
  if (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity)) return wrong('has a length that it cannot have');
  if (schema.enum && !schema.enum.includes(value)) return wrong('is not one of its words');
  if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) return wrong(`does not have the form ${schema.pattern}`);
  return undefined;
}
