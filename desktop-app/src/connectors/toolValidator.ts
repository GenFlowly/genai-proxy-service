import { ConnectorError, MessageCode } from './messages';

/**
 * The proxy's check of a tool record before it is saved (genai-proxy-server
 * CustomerToolValidator, for http records, with CredentialHeaders and SecretRedaction.redactLog),
 * so an import the cloud would refuse is refused here with the same message. JSON fields arrive
 * parsed; a missing one reads as the empty text the proxy would have, which is not JSON.
 */

export interface ToolDraft {
  name: string;
  description: string;
  provider: string;
  status: string;
  origin: string;
  parameters: unknown;
  request: unknown;
  responseTransform: unknown;
}

const BUILTIN_TOOL_NAMES = ['generate_pdf', 'web_search'];
const ALLOWED_METHODS = ['DELETE', 'GET', 'PATCH', 'POST', 'PUT'];
const ALLOWED_PROVIDERS = ['http', 'mcp'];
const ALLOWED_STATUSES = ['active', 'disabled', 'draft'];
const ALLOWED_ORIGINS = ['manual', 'openapi'];
const ALLOWED_PROPERTY_TYPES = ['boolean', 'integer', 'number', 'string'];
const ALLOWED_TRANSFORM_MODES = ['json', 'json_path', 'text'];
const ALLOWED_BODY_TYPES = ['form', 'json'];
const MAX_PROPERTIES = 20;
const MAX_RESPONSE_CHARS = 32000;
const MIN_DESCRIPTION_LENGTH = 10;
const MAX_DESCRIPTION_LENGTH = 1024;

const NAME_REGEX = /^[a-z][a-z0-9_]{2,63}$/;
const PROPERTY_NAME_REGEX = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLACEHOLDER_REGEX = /\{\{([^}]*)}}/g;
const PLACEHOLDER_BODY_REGEX = /^(args|credential)\.([A-Za-z_][A-Za-z0-9_]*)$/;

/** Kotlin's Char.isWhitespace, which String.trim and isBlank use. */
const KT_SPACE = '\\t\\n\\x0b\\x0c\\r\\x1c-\\x1f \\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000';
const KT_TRIM = new RegExp(`^[${KT_SPACE}]+|[${KT_SPACE}]+$`, 'g');
export const ktTrim = (text: string): string => text.replace(KT_TRIM, '');

type Json = Record<string, unknown>;
const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const isPrimitive = (value: unknown) => typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
const list = (values: string[]) => [...values].sort().join(', ');

function check(condition: boolean, code: MessageCode, params: Record<string, string | number> = {}): void {
  if (!condition) fail(code, params);
}

function fail(code: MessageCode, params: Record<string, string | number> = {}): never {
  throw new ConnectorError(code, Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)])));
}

function parseObject(raw: unknown, notJson: MessageCode, notObject: MessageCode): Json {
  if (raw === undefined || raw === null) fail(notJson);
  if (!isObject(raw)) fail(notObject);
  return raw;
}

// CredentialHeaders and SecretRedaction.redactLog.

const CREDENTIAL_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'api-key', 'apikey', 'x-auth-token', 'x-access-token']);
const MARKER = '[redacted]';
const KC = 'A-Za-z0-9_\\-';
const JAVA_SPACE = '[ \\t\\n\\v\\f\\r]';
const LABELLED = new RegExp(`(?<![\\p{L}\\p{Nd}_])(authorization|x-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password)(["']?${JAVA_SPACE}*[:=]${JAVA_SPACE}*["']?)(?:bearer${JAVA_SPACE}+)?[^ \\t\\n\\v\\f\\r"',;&}\\]]+`, 'giu');
const QUERY_PARAM = /([?&][a-z_-]*(?:key|token|secret|signature|sig)=)[^& \t\n\v\f\r"'#]+/gi;
const BEARER = new RegExp(`(?<![\\p{L}\\p{Nd}_])bearer${JAVA_SPACE}+[A-Za-z0-9._~+/=\\-]+`, 'giu');
const JWT = /(?<![\p{L}\p{Nd}_])eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/gu;
const VENDOR_PREFIXED = new RegExp(`(?<![A-Za-z0-9])(?:sk-|sk_|xai-|gsk_|pa-|AIza|hf_|tvly-|ek_|gfy_|fm2_|ghp_|github_pat_|xoxb-|xoxp-)(?:[${KC}*\\u{2026}]|\\.{2,})+`, 'gu');
const MASKED_WITH_TAIL = new RegExp(`(?<![${KC}])[${KC}]*(?:\\*{3,}|\\u{2026}|\\.{3,})[${KC}]+`, 'gu');
const MASKED_WITH_HEAD = new RegExp(`(?<![${KC}])[${KC}]{2,}\\*{3,}`, 'g');
const SECRET_RUN = new RegExp(`(?<![${KC}+/])[${KC}+/]{32,}=*`, 'g');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f_-]+$/i;

const looksLikeSecret = (run: string) => !UUID.test(run) && !HEX.test(run) && /[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run);

/** SecretRedaction.redactLog: whether a log line would have anything masked. */
function redactsForLog(text: string): boolean {
  if (!text) return false;
  let out = text.replace(LABELLED, (_m, label: string, sep: string) => `${label}${sep}${MARKER}`);
  out = out.replace(QUERY_PARAM, (_m, head: string) => `${head}${MARKER}`);
  out = out.replace(BEARER, `Bearer ${MARKER}`);
  out = out.replace(JWT, MARKER);
  out = out.replace(VENDOR_PREFIXED, MARKER);
  out = out.replace(MASKED_WITH_TAIL, MARKER);
  out = out.replace(MASKED_WITH_HEAD, MARKER);
  out = out.replace(SECRET_RUN, (run) => (looksLikeSecret(run) ? MARKER : run));
  return out !== text;
}

/** CredentialHeaders.holdsPlainSecret: a credential header naming no credential, or any header with a key-shaped token. */
export function holdsPlainSecret(name: string, value: string): boolean {
  if (CREDENTIAL_HEADERS.has(ktTrim(name).toLowerCase()) && !value.includes('{{credential.')) return true;
  return redactsForLog(value.replace(/\{\{[^}]*}}/g, ''));
}

// The validator.

function validateParameters(raw: unknown): Set<string> {
  const root = parseObject(raw, 'TOOL_PARAMETERS_NOT_JSON', 'TOOL_PARAMETERS_NOT_JSON_OBJECT');
  const unknownRoot = Object.keys(root).filter((k) => !['type', 'properties', 'required', 'additionalProperties'].includes(k));
  check(unknownRoot.length === 0, 'TOOL_PARAMETERS_UNKNOWN_FIELDS', { fields: list(unknownRoot) });
  const type = typeof root.type === 'string' ? root.type : null;
  if (type !== 'object') {
    if (type === null) fail('TOOL_PARAMETERS_TYPE_MISSING');
    fail('TOOL_PARAMETERS_TYPE_WRONG', { type });
  }
  if (Object.hasOwn(root, 'additionalProperties')) check(typeof root.additionalProperties === 'boolean', 'TOOL_PARAMETERS_ADDITIONAL_PROPERTIES');
  const properties = root.properties;
  if (!isObject(properties)) fail('TOOL_PARAMETERS_PROPERTIES_MISSING');
  const names = Object.keys(properties);
  check(names.length <= MAX_PROPERTIES, 'TOOL_PARAMETERS_TOO_MANY', { count: names.length, max: MAX_PROPERTIES });
  for (const name of names) validateProperty(name, properties[name]);
  if (Object.hasOwn(root, 'required')) {
    const required = root.required;
    if (!Array.isArray(required)) fail('TOOL_PARAMETERS_REQUIRED_NOT_ARRAY');
    required.forEach((element, index) => {
      if (typeof element !== 'string') fail('TOOL_PARAMETERS_REQUIRED_ENTRY_NOT_STRING', { index: index + 1 });
      if (!Object.hasOwn(properties, element)) {
        if (names.length === 0) fail('TOOL_PARAMETERS_REQUIRED_NONE_DECLARED', { name: element });
        fail('TOOL_PARAMETERS_REQUIRED_UNDECLARED', { name: element, declared: list(names) });
      }
    });
  }
  return new Set(names);
}

function validateProperty(name: string, schema: unknown): void {
  check(PROPERTY_NAME_REGEX.test(name), 'TOOL_PARAMETER_NAME_INVALID', { name });
  if (!isObject(schema)) fail('TOOL_PARAMETER_NOT_OBJECT', { name });
  const unknown = Object.keys(schema).filter((k) => !['type', 'description', 'enum'].includes(k));
  check(unknown.length === 0, 'TOOL_PARAMETER_UNKNOWN_FIELDS', { name, fields: list(unknown) });
  const type = typeof schema.type === 'string' ? schema.type : null;
  if (type === null) fail('TOOL_PARAMETER_TYPE_MISSING', { name, allowed: ALLOWED_PROPERTY_TYPES.join(', ') });
  check(ALLOWED_PROPERTY_TYPES.includes(type), 'TOOL_PARAMETER_TYPE_UNSUPPORTED', { name, type, allowed: ALLOWED_PROPERTY_TYPES.join(', ') });
  if (Object.hasOwn(schema, 'description')) check(typeof schema.description === 'string', 'TOOL_PARAMETER_DESCRIPTION_NOT_TEXT', { name });
  if (Object.hasOwn(schema, 'enum')) {
    const values = schema.enum;
    if (!Array.isArray(values) || values.length === 0) fail('TOOL_PARAMETER_ENUM_INVALID', { name });
    for (const value of values) check(isPrimitive(value), 'TOOL_PARAMETER_ENUM_NOT_SCALAR', { name });
  }
}

function validateUrl(url: string): void {
  const separator = url.indexOf('://');
  check(separator > 0, 'TOOL_URL_NOT_ABSOLUTE', { url });
  check(url.slice(0, 8).toLowerCase() === 'https://', 'TOOL_URL_NOT_HTTPS', { url });
  const afterScheme = separator + 3;
  const slash = url.indexOf('/', afterScheme);
  const pathStart = slash === -1 ? url.length : slash;
  const authority = url.slice(0, pathStart);
  check(!authority.includes('{{'), 'TOOL_URL_HOST_PLACEHOLDER', { authority });
  check(ktTrim(url.slice(afterScheme, pathStart)) !== '', 'TOOL_URL_NO_HOST', { url });
}

function stringMapValues(element: unknown, field: string): string[] {
  if (element === undefined || element === null) return [];
  if (!isObject(element)) fail('TOOL_REQUEST_FIELD_NOT_OBJECT', { field });
  return Object.entries(element).map(([key, value]) => {
    if (typeof value !== 'string') fail('TOOL_REQUEST_FIELD_VALUE_NOT_TEXT', { field, key });
    return value;
  });
}

function collectStrings(element: unknown, into: string[]): void {
  if (typeof element === 'string') into.push(element);
  else if (Array.isArray(element)) element.forEach((e) => collectStrings(e, into));
  else if (isObject(element)) Object.values(element).forEach((e) => collectStrings(e, into));
}

function validatePlaceholders(value: string, declared: Set<string>): void {
  for (const match of value.matchAll(PLACEHOLDER_REGEX)) {
    const parsed = PLACEHOLDER_BODY_REGEX.exec(ktTrim(match[1]));
    if (!parsed) fail('TOOL_PLACEHOLDER_INVALID', { placeholder: match[0] });
    const [, namespace, key] = parsed;
    if (namespace === 'args' && !declared.has(key)) {
      if (declared.size === 0) fail('TOOL_PLACEHOLDER_NONE_DECLARED', { placeholder: `{{args.${key}}}` });
      fail('TOOL_PLACEHOLDER_UNDECLARED', { placeholder: `{{args.${key}}}`, declared: list([...declared]) });
    }
  }
}

function validateRequest(raw: unknown, declared: Set<string>): void {
  const request = parseObject(raw, 'TOOL_REQUEST_NOT_JSON', 'TOOL_REQUEST_NOT_JSON_OBJECT');
  const unknown = Object.keys(request).filter((k) => !['method', 'url', 'headers', 'query', 'body', 'bodyType'].includes(k));
  check(unknown.length === 0, 'TOOL_REQUEST_UNKNOWN_FIELDS', { fields: list(unknown) });
  const method = typeof request.method === 'string' ? request.method : null;
  if (method === null) fail('TOOL_REQUEST_METHOD_MISSING');
  check(ALLOWED_METHODS.includes(method), 'TOOL_METHOD_NOT_ALLOWED', { method, allowed: ALLOWED_METHODS.join(', ') });
  const url = typeof request.url === 'string' ? request.url : null;
  if (url === null) fail('TOOL_REQUEST_URL_MISSING');
  validateUrl(url);
  const templated = [url, ...stringMapValues(request.headers, 'headers'), ...stringMapValues(request.query, 'query')];
  const body = request.body;
  if (body !== undefined && body !== null) {
    check(isObject(body), 'TOOL_REQUEST_BODY_NOT_OBJECT');
    collectStrings(body, templated);
    const bodyType = typeof request.bodyType === 'string' ? request.bodyType : 'json';
    check(ALLOWED_BODY_TYPES.includes(bodyType), 'TOOL_REQUEST_BODY_TYPE_INVALID', { allowed: ALLOWED_BODY_TYPES.join(', ') });
  }
  for (const text of templated) validatePlaceholders(text, declared);
  if (isObject(request.headers)) {
    for (const [header, value] of Object.entries(request.headers)) check(!holdsPlainSecret(header, value as string), 'TOOL_HEADER_PLAIN_TEXT_SECRET', { header });
  }
}

function validateResponseTransform(raw: unknown): void {
  const transform = parseObject(raw, 'TOOL_RESPONSE_TRANSFORM_NOT_JSON', 'TOOL_RESPONSE_TRANSFORM_NOT_JSON_OBJECT');
  const unknown = Object.keys(transform).filter((k) => !['mode', 'path', 'maxChars'].includes(k));
  check(unknown.length === 0, 'TOOL_RESPONSE_TRANSFORM_UNKNOWN_FIELDS', { fields: list(unknown) });
  const mode = typeof transform.mode === 'string' ? transform.mode : null;
  if (mode === null) fail('TOOL_RESPONSE_TRANSFORM_MODE_MISSING');
  check(ALLOWED_TRANSFORM_MODES.includes(mode), 'TOOL_RESPONSE_TRANSFORM_MODE_INVALID', { mode, allowed: ALLOWED_TRANSFORM_MODES.join(', ') });
  if (mode === 'json_path') check(typeof transform.path === 'string' && ktTrim(transform.path) !== '', 'TOOL_RESPONSE_TRANSFORM_PATH_MISSING');
  if (Object.hasOwn(transform, 'maxChars')) {
    const value = transform.maxChars;
    if (typeof value !== 'number' || !Number.isInteger(value) || Math.abs(value) > 2 ** 31 - 1) fail('TOOL_RESPONSE_TRANSFORM_MAX_CHARS_NOT_INTEGER');
    check(value >= 1 && value <= MAX_RESPONSE_CHARS, 'TOOL_RESPONSE_TRANSFORM_MAX_CHARS_OUT_OF_RANGE', { value, max: MAX_RESPONSE_CHARS });
  }
}

/** CustomerToolValidator.validate for an http record: a ConnectorError naming the first problem. */
export function validateDraft(draft: ToolDraft): void {
  check(NAME_REGEX.test(draft.name), 'TOOL_NAME_INVALID', { name: draft.name });
  check(!BUILTIN_TOOL_NAMES.includes(draft.name), 'TOOL_NAME_RESERVED', { name: draft.name, builtInNames: BUILTIN_TOOL_NAMES.join(', ') });
  const description = ktTrim(draft.description);
  check(description.length >= MIN_DESCRIPTION_LENGTH, 'TOOL_DESCRIPTION_TOO_SHORT', { length: description.length, min: MIN_DESCRIPTION_LENGTH });
  check(description.length <= MAX_DESCRIPTION_LENGTH, 'TOOL_DESCRIPTION_TOO_LONG', { length: description.length, max: MAX_DESCRIPTION_LENGTH });
  check(ALLOWED_PROVIDERS.includes(draft.provider), 'TOOL_PROVIDER_UNSUPPORTED', { provider: draft.provider, allowed: ALLOWED_PROVIDERS.join(', ') });
  check(ALLOWED_STATUSES.includes(draft.status), 'TOOL_STATUS_INVALID', { status: draft.status, allowed: ALLOWED_STATUSES.join(', ') });
  check(ALLOWED_ORIGINS.includes(draft.origin), 'TOOL_ORIGIN_INVALID', { origin: draft.origin, allowed: ALLOWED_ORIGINS.join(', ') });
  const declared = validateParameters(draft.parameters);
  validateRequest(draft.request, declared);
  validateResponseTransform(draft.responseTransform);
}
