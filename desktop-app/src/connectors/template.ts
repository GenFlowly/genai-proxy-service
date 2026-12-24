import { ConnectorError } from './messages';
import { PY_SPACE, PyDict, PyValue, str, truthy, typeName } from './py';
import { pyQuote } from './safeClient';

/**
 * `{{args.x}}` and `{{credential.x}}` in a tool's request, rendered as the cloud renders them
 * (retrieval-server graph_tools/providers/template.py): substituted, never evaluated; an unknown
 * name is an error rather than an empty string; a value placed in a URL path is percent-encoded
 * so it can't leave its segment; and nothing that still reads `{{` reaches the wire.
 */

const PLACEHOLDER = new RegExp(`\\{\\{[${PY_SPACE}]*(args|credential)\\.([A-Za-z0-9_]+)[${PY_SPACE}]*\\}\\}`, 'g');
const PLACEHOLDER_ONLY = new RegExp(`^${PLACEHOLDER.source}$`);

/** A template that can't be rendered; its message names the placeholder, never a value. */
export class TemplateError extends ConnectorError {}

export type Values = Map<string, PyValue>;

export function argNames(template: string): Set<string> {
  const names = new Set<string>();
  for (const m of (template ?? '').matchAll(PLACEHOLDER)) if (m[1] === 'args') names.add(m[2]);
  return names;
}

export const hasPlaceholder = (template: string): boolean => (template ?? '').includes('{{');

function lookup(namespace: string, key: string, args: Values, credentials: Values): PyValue {
  const source = namespace === 'args' ? args : credentials;
  if (!source.has(key)) throw new TemplateError(namespace === 'args' ? 'TEMPLATE_ARGUMENT_MISSING' : 'TEMPLATE_CREDENTIAL_MISSING', { name: `${namespace}.${key}` });
  const value = source.get(key)!;
  if (value === null) throw new TemplateError('TEMPLATE_VALUE_EMPTY', { name: `${namespace}.${key}` });
  return value;
}

const stringify = (value: PyValue): string => (typeof value === 'boolean' ? (value ? 'true' : 'false') : str(value));

/** template.render: `encode` percent-encodes each substituted value, for a URL path. */
export function render(template: PyValue | undefined, args: Values, credentials: Values, encode = false): string {
  if (template === null || template === undefined) return '';
  if (typeof template !== 'string') throw new TemplateError('TEMPLATE_NOT_A_STRING', { type: typeName(template) });
  const rendered = template.replace(PLACEHOLDER, (_m, namespace: string, key: string) => {
    const raw = stringify(lookup(namespace, key, args, credentials));
    return encode ? pyQuote(raw) : raw;
  });
  if (hasPlaceholder(rendered)) throw new TemplateError('TEMPLATE_UNRESOLVED_PLACEHOLDER', { example: '{{...}}', opener: '{{' });
  return rendered;
}

/** template.render_mapping, for headers and query parameters: names are literal. */
export function renderMapping(mapping: PyValue | undefined, args: Values, credentials: Values): Map<string, string> {
  const out = new Map<string, string>();
  if (!truthy(mapping ?? null)) return out;
  if (!(mapping instanceof Map)) throw new TypeError(`'${typeName(mapping)}' object has no attribute 'items'`);
  for (const [key, value] of mapping as PyDict) {
    if (typeof key !== 'string') throw new TemplateError('TEMPLATE_NAME_NOT_A_STRING');
    if (hasPlaceholder(key)) throw new TemplateError('TEMPLATE_NAME_TEMPLATED', { name: key });
    out.set(key, render(value, args, credentials));
  }
  return out;
}

/** template.render_body: a leaf that is exactly one placeholder takes the value's own type. */
export function renderBody(body: PyValue | undefined, args: Values, credentials: Values): PyValue {
  if (body === null || body === undefined) return null;
  if (typeof body === 'string') {
    const only = PLACEHOLDER_ONLY.exec(body.replace(new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, 'g'), ''));
    if (only) return lookup(only[1], only[2], args, credentials);
    return render(body, args, credentials);
  }
  if (body instanceof Map) {
    const out = new Map<PyValue, PyValue>();
    for (const [key, value] of body) {
      if (typeof key !== 'string') throw new TemplateError('TEMPLATE_BODY_KEY_NOT_A_STRING');
      if (hasPlaceholder(key)) throw new TemplateError('TEMPLATE_BODY_KEY_TEMPLATED', { key });
      out.set(key, renderBody(value, args, credentials));
    }
    return out;
  }
  if (Array.isArray(body)) return body.map((item) => renderBody(item, args, credentials));
  return body;
}
