/**
 * Enough of JSON Schema (draft 2020-12) to check the stream frames against streamSchema.json:
 * type, const, enum, required, properties, additionalProperties, items, minimum, oneOf and
 * `#/$defs/…` references. Returns the problems found, each with its path; none means valid.
 */
export type Schema = Record<string, unknown>;

type Problem = string;

function typeOf(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number';
  return typeof value;
}

function resolve(ref: string, root: Schema): Schema {
  if (!ref.startsWith('#/')) throw new Error(`unsupported $ref ${ref}`);
  let at: unknown = root;
  for (const part of ref.slice(2).split('/')) at = (at as Record<string, unknown>)[part];
  if (!at || typeof at !== 'object') throw new Error(`unresolved $ref ${ref}`);
  return at as Schema;
}

export function validate(value: unknown, schema: Schema, root: Schema = schema, path = '$'): Problem[] {
  const problems: Problem[] = [];
  if (typeof schema.$ref === 'string') return validate(value, resolve(schema.$ref, root), root, path);
  if ('const' in schema && JSON.stringify(value) !== JSON.stringify(schema.const)) problems.push(`${path}: expected ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`);
  if (Array.isArray(schema.enum) && !schema.enum.some((option) => JSON.stringify(option) === JSON.stringify(value))) problems.push(`${path}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`);
  if (schema.type !== undefined) {
    const allowed = Array.isArray(schema.type) ? (schema.type as string[]) : [schema.type as string];
    const actual = typeOf(value);
    const ok = allowed.some((t) => t === actual || (t === 'number' && actual === 'integer'));
    if (!ok) problems.push(`${path}: expected ${allowed.join('|')}, got ${actual}`);
  }
  if (typeof schema.minimum === 'number' && typeof value === 'number' && value < schema.minimum) problems.push(`${path}: ${value} is below ${schema.minimum}`);
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const record = value as Record<string, unknown>;
    for (const key of (schema.required as string[] | undefined) ?? []) if (!(key in record)) problems.push(`${path}: missing ${key}`);
    const properties = (schema.properties as Record<string, Schema> | undefined) ?? {};
    for (const [key, sub] of Object.entries(properties)) if (key in record) problems.push(...validate(record[key], sub, root, `${path}.${key}`));
    if (schema.additionalProperties !== undefined) {
      for (const key of Object.keys(record)) {
        if (key in properties) continue;
        if (schema.additionalProperties === false) problems.push(`${path}: unexpected ${key}`);
        else if (typeof schema.additionalProperties === 'object') problems.push(...validate(record[key], schema.additionalProperties as Schema, root, `${path}.${key}`));
      }
    }
  }
  if (Array.isArray(value) && schema.items && typeof schema.items === 'object') {
    value.forEach((item, i) => problems.push(...validate(item, schema.items as Schema, root, `${path}[${i}]`)));
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = (schema.oneOf as Schema[]).filter((option) => validate(value, option, root, path).length === 0);
    if (matches.length !== 1) problems.push(`${path}: matches ${matches.length} of the ${schema.oneOf.length} alternatives`);
  }
  return problems;
}

/** Throws with every problem when `value` breaks `schema`. */
export function assertValid(value: unknown, schema: Schema): void {
  const problems = validate(value, schema);
  if (problems.length) throw new Error(`${JSON.stringify(value)}\n${problems.join('\n')}`);
}
