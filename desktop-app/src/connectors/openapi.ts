import crypto from 'crypto';
import { ConnectorError, MessageCode, messageText } from './messages';
import {
  among, collapseSpace, compareStr, get, head, inStrSet, isDict, isScalar, len, list, lstrip, or, PyDict, PyError, PyValue,
  rstrip, set, str, strip, toJs, truthy,
} from './py';
import { JsonDecodeError, loads } from './pyJson';
import { safeLoad } from './pyYaml';
import { FetchDeps, safeRequest, SafeResponse, UnsafeRequestError } from './safeClient';
import { ktTrim, validateDraft } from './toolValidator';

/**
 * An API description (OpenAPI 3 or Swagger 2) read into tool records as the cloud reads it:
 * retrieval-server's reader (graph_tools/providers/openapi.py) and preview route
 * (routes/connectors.py), and the proxy's import (ConnectorsService.importOpenApi). The same
 * document gives the same operations, warnings, skipped list and request templates, so a
 * connector added on the Mac without an account is the one the cloud would have made.
 */

const MAX_OPERATIONS = 200;
const MAX_PARAMETERS_PER_OPERATION = 20;
const MAX_REF_DEPTH = 8;
const MAX_DESCRIPTION_CHARS = 1024;
const MIN_DESCRIPTION_CHARS = 10;
const SUPPORTED_METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;
const SCALAR_TYPES = new Set(['string', 'number', 'integer', 'boolean']);

/** A spec is a document, not a download (routes/connectors.py). */
const MAX_SPEC_BYTES = 4 * 1024 * 1024;
const SPEC_TIMEOUT_MS = 20_000;

/** The proxy's cap on one import. */
export const MAX_IMPORTED_OPERATIONS = 20;

const NAME_CLEAN = /[^a-z0-9_]+/g;
const NAME_VALID = /^[a-z][a-z0-9_]{2,63}$/;

class SpecError extends ConnectorError {}

/** This operation can't be a tool; it is skipped with the reason. */
class Unimportable extends Error {}

function slug(text: PyValue): string {
  const out = strip(strip(or(text, '')).toLowerCase().replace(NAME_CLEAN, '_'), '_');
  return out.replace(/_+/g, '_');
}

/** openapi.tool_name_for: the spec's operationId as a legal tool name, else method and path. */
function toolNameFor(operationId: PyValue, method: string, path: string): string {
  let candidate = slug(operationId);
  if (!NAME_VALID.test(candidate)) {
    const pathPart = slug(path.split('{').join('').split('}').join(''));
    candidate = slug(`${method}_${pathPart}`);
  }
  if (!candidate || /^[0-9]/.test(candidate)) candidate = `op_${candidate}`;
  candidate = candidate.slice(0, 64);
  while (candidate && !NAME_VALID.test(candidate)) {
    if (candidate.length < 3) candidate = `${candidate}_op`.slice(0, 64);
    else {
      candidate = rstrip(candidate, '_');
      if (!candidate) return 'operation';
      if (!NAME_VALID.test(candidate)) {
        candidate = rstrip(`op_${lstrip(candidate, '_')}`.slice(0, 64), '_');
        break;
      }
    }
  }
  return NAME_VALID.test(candidate) ? candidate : 'operation';
}

function resolveRef(spec: PyDict, ref: PyValue, depth: number): PyDict {
  if (depth > MAX_REF_DEPTH) throw new SpecError('SPEC_REF_TOO_DEEP');
  if (typeof ref !== 'string') throw new PyError(`'${typeof ref}' object has no attribute 'startswith'`);
  if (!ref.startsWith('#/')) throw new SpecError('SPEC_REF_NOT_LOCAL', { ref });
  let node: PyValue = spec;
  for (const raw of ref.slice(2).split('/')) {
    const part = raw.split('~1').join('/').split('~0').join('~');
    if (!isDict(node) || !node.has(part)) throw new SpecError('SPEC_REF_UNRESOLVED', { ref });
    node = node.get(part)!;
  }
  if (!isDict(node)) throw new SpecError('SPEC_REF_NOT_AN_OBJECT', { ref });
  return node;
}

function deref(spec: PyDict, node: PyValue): PyValue {
  let seen = 0;
  while (isDict(node) && node.has('$ref')) {
    node = resolveRef(spec, node.get('$ref')!, seen);
    seen++;
    if (seen > MAX_REF_DEPTH) throw new SpecError('SPEC_REF_CHAIN_TOO_LONG');
  }
  return node;
}

function serverUrl(spec: PyDict): string {
  const servers = get(spec, 'servers');
  if (Array.isArray(servers) && servers.length) {
    const first = servers[0];
    if (isDict(first)) {
      const url = strip(or(get(first, 'url'), ''));
      if (url) return rstrip(url, '/');
    }
  }
  const host = strip(or(get(spec, 'host'), ''));
  if (host) {
    let scheme: PyValue = 'https';
    const schemes = get(spec, 'schemes');
    if (Array.isArray(schemes) && schemes.length && !schemes.includes('https')) scheme = schemes[0];
    const base = rstrip(or(get(spec, 'basePath'), ''), '/');
    return `${str(scheme)}://${host}${base}`;
  }
  throw new SpecError('SPEC_NO_SERVER');
}

/** A tool argument from a spec schema, or null when it isn't a flat scalar the model fills in. */
function propertySchema(schema: PyDict, description: PyValue): PyDict | null {
  let type = get(schema, 'type');
  if (Array.isArray(type)) type = type.find((t) => inStrSet(t, SCALAR_TYPES)) ?? null;
  if (!inStrSet(type, SCALAR_TYPES)) return null;
  const prop: PyDict = new Map([['type', type]]);
  const text = strip(or(or(description, get(schema, 'description')), ''));
  if (text) prop.set('description', head(text, 300));
  const values = get(schema, 'enum');
  if (Array.isArray(values) && values.length && values.every(isScalar)) prop.set('enum', values.slice(0, 20));
  return prop;
}

interface Parameters {
  properties: PyDict;
  required: PyValue[];
  inPath: Map<string, PyValue>;
  inQuery: Map<string, PyValue>;
  inHeader: Map<string, PyValue>;
  warnings: string[];
}

function collectParameters(spec: PyDict, operation: PyDict, pathItem: PyDict): Parameters {
  const out: Parameters = { properties: new Map(), required: [], inPath: new Map(), inQuery: new Map(), inHeader: new Map(), warnings: [] };
  const raw = [...list(or(get(pathItem, 'parameters'), [])), ...list(or(get(operation, 'parameters'), []))];
  for (const item of raw) {
    const entry = deref(spec, item);
    if (!isDict(entry)) continue;
    const name = strip(or(get(entry, 'name'), ''));
    const location = get(entry, 'in');
    if (!name || !among(location, ['path', 'query', 'header'])) {
      if (among(location, ['cookie', 'formData'])) out.warnings.push(`parameter '${name}' in ${str(location)} was skipped`);
      continue;
    }
    const schema = or(deref(spec, or(get(entry, 'schema'), entry)), new Map());
    const prop = propertySchema(isDict(schema) ? schema : new Map(), get(entry, 'description', ''));
    if (prop === null) {
      out.warnings.push(`parameter '${name}' has a type this tool format cannot express and was skipped`);
      continue;
    }
    const key = slug(name) || name;
    if (out.properties.has(key)) continue;
    out.properties.set(key, prop);
    if (truthy(get(entry, 'required')) || location === 'path') out.required.push(key);
    (location === 'path' ? out.inPath : location === 'query' ? out.inQuery : out.inHeader).set(name, key);
  }
  return out;
}

interface Body {
  template: PyDict | null;
  properties: PyDict;
  required: PyValue[];
  warnings: string[];
}

function collectBody(spec: PyDict, operation: PyDict): Body {
  const out: Body = { template: null, properties: new Map(), required: [], warnings: [] };
  const requestBody = deref(spec, get(operation, 'requestBody'));
  if (!isDict(requestBody)) return out;
  const content = get(requestBody, 'content');
  if (!isDict(content)) return out;
  const media = [...content].find(([k]) => str(k).toLowerCase().includes('json'))?.[1] ?? null;
  if (!isDict(media)) {
    out.warnings.push('the request body is not JSON and was skipped');
    return out;
  }
  const schema = or(deref(spec, get(media, 'schema')), new Map());
  if (!isDict(schema) || !(get(schema, 'type') === null || get(schema, 'type') === 'object')) {
    out.warnings.push('the request body is not an object and was skipped');
    return out;
  }
  const bodyRequired = set(or(get(schema, 'required'), []));
  const properties = or(get(schema, 'properties'), new Map());
  if (!isDict(properties)) throw new PyError("object has no attribute 'items'");
  const body: PyDict = new Map();
  for (const [name, rawProp] of properties) {
    const resolved = deref(spec, rawProp);
    if (!isDict(resolved)) continue;
    const prop = propertySchema(resolved, get(resolved, 'description', ''));
    const key = slug(name) || name;
    if (prop === null) {
      if (bodyRequired.has(name)) throw new Unimportable(`required body field '${str(name)}' has a type this tool format cannot express`);
      out.warnings.push(`body field '${str(name)}' was skipped (unsupported type)`);
      continue;
    }
    if (out.properties.has(key)) continue;
    out.properties.set(key, prop);
    body.set(name, `{{args.${str(key)}}}`);
    if (bodyRequired.has(name)) out.required.push(key);
  }
  out.template = body.size ? body : null;
  return out;
}

function descriptionFor(operation: PyDict, method: string, path: string): string {
  let text = strip(or(get(operation, 'summary'), ''));
  const detail = strip(or(get(operation, 'description'), ''));
  if (detail && detail !== text) text = text ? strip(strip(`${text}. ${detail}`, '. ')) : detail;
  if (!text) text = `Call ${method.toUpperCase()} ${path} on this API.`;
  text = collapseSpace(text);
  if (len(text) < MIN_DESCRIPTION_CHARS) text = `${text} Calls ${method.toUpperCase()} ${path}.`;
  return head(text, MAX_DESCRIPTION_CHARS);
}

/** One operation as preview returns it: a tool record minus its credential reference. */
export interface SpecOperation {
  name: string;
  description: string;
  method: string;
  path: string;
  parameters: unknown;
  request: unknown;
  responseTransform: unknown;
  warnings: string[];
}

export interface SkippedOperation {
  operationId: string;
  reason: string;
}

interface Parsed {
  title: string;
  serverUrl: string;
  operations: PyDict[];
  skipped: { operationId: PyValue; reason: string }[];
}

function operationRecord(spec: PyDict, path: PyValue, pathItem: PyDict, method: string, operation: PyDict, server: string, usedNames: Set<string>): PyDict {
  const params = collectParameters(spec, operation, pathItem);
  const body = collectBody(spec, operation);
  const warnings = [...params.warnings, ...body.warnings];
  const props = params.properties;
  for (const [key, prop] of body.properties) if (!props.has(key)) props.set(key, prop);
  const required = [...new Set([...params.required, ...body.required])];
  if (props.size > MAX_PARAMETERS_PER_OPERATION) {
    throw new Unimportable(`it takes ${props.size} arguments, more than the ${MAX_PARAMETERS_PER_OPERATION} a single tool can usefully expose`);
  }
  if (typeof path !== 'string') throw new PyError('expected string or bytes-like object');
  const templated = new Set([...path.matchAll(/\{([^{}]+)\}/g)].map((m) => m[1]));
  const leftover = [...templated].filter((n) => !params.inPath.has(n)).sort(compareStr);
  // Appended to the server's address, anything else before the first slash would be part of its host.
  if (!path.startsWith('/')) throw new Unimportable("the path does not start with '/'");
  if (leftover.length) throw new Unimportable(`the path needs ${leftover.join(', ')}, which the spec does not declare as parameters`);
  let urlPath = path;
  for (const [rawName, key] of params.inPath) urlPath = urlPath.split(`{${rawName}}`).join(`{{args.${str(key)}}}`);

  let name = toolNameFor(or(get(operation, 'operationId'), ''), method, path);
  if (usedNames.has(name)) {
    let suffix = 2;
    while (usedNames.has(`${name}_${suffix}`.slice(0, 64))) suffix++;
    name = `${name}_${suffix}`.slice(0, 64);
  }
  const placeholders = (m: Map<string, PyValue>): PyDict => new Map([...m].map(([h, k]) => [h, `{{args.${str(k)}}}`]));
  return new Map<PyValue, PyValue>([
    ['name', name],
    ['description', descriptionFor(operation, method, path)],
    ['parameters', new Map<PyValue, PyValue>([['type', 'object'], ['properties', props], ['required', required]])],
    ['provider', 'http'],
    ['request', new Map<PyValue, PyValue>([
      ['method', method.toUpperCase()],
      ['url', `${server}${urlPath}`],
      ['headers', placeholders(params.inHeader)],
      ['query', placeholders(params.inQuery)],
      ['body', body.template],
      ['bodyType', 'json'],
    ])],
    ['responseTransform', new Map<PyValue, PyValue>([['mode', 'json'], ['maxChars', 8000n]])],
    ['method', method.toUpperCase()],
    ['path', path],
    ['warnings', warnings],
  ]);
}

/** openapi.operations_from_spec. */
function operationsFromSpec(spec: PyValue): Parsed {
  if (!isDict(spec)) throw new SpecError('SPEC_NOT_AN_OBJECT');
  if (!truthy(or(get(spec, 'openapi'), get(spec, 'swagger')))) throw new SpecError('SPEC_NOT_OPENAPI');
  const paths = get(spec, 'paths');
  if (!isDict(paths) || !paths.size) throw new SpecError('SPEC_NO_PATHS');
  const server = serverUrl(spec);
  const info = or(get(spec, 'info'), new Map());
  if (!isDict(info)) throw new PyError("object has no attribute 'get'");
  const title = strip(or(get(info, 'title'), 'API'));

  const operations: PyDict[] = [];
  const skipped: Parsed['skipped'] = [];
  const usedNames = new Set<string>();
  for (const [path, pathItem] of paths) {
    if (!isDict(pathItem)) continue;
    for (const method of SUPPORTED_METHODS) {
      const operation = get(pathItem, method);
      if (!isDict(operation)) continue;
      const operationId = or(get(operation, 'operationId'), `${method} ${str(path)}`);
      if (operations.length >= MAX_OPERATIONS) {
        skipped.push({ operationId, reason: `only the first ${MAX_OPERATIONS} operations are imported` });
        continue;
      }
      if (truthy(get(operation, 'deprecated'))) {
        skipped.push({ operationId, reason: 'the spec marks this operation deprecated' });
        continue;
      }
      let record: PyDict;
      try {
        record = operationRecord(spec, path, pathItem, method, operation, server, usedNames);
      } catch (e) {
        if (e instanceof Unimportable || e instanceof SpecError) {
          skipped.push({ operationId, reason: e.message });
          continue;
        }
        throw e;
      }
      operations.push(record);
      usedNames.add(record.get('name') as string);
    }
  }
  return { title, serverUrl: server, operations, skipped };
}

/** routes/connectors._parse_spec_text: JSON first, then YAML. */
function parseSpecText(text: string): PyValue {
  try {
    return loads(text);
  } catch (e) {
    if (!(e instanceof JsonDecodeError)) throw e;
  }
  let loaded: PyValue;
  try {
    loaded = safeLoad(text);
  } catch {
    throw new SpecError('SPEC_NOT_JSON_OR_YAML');
  }
  if (!isDict(loaded)) throw new SpecError('SPEC_PARSED_NOT_AN_OBJECT');
  return loaded;
}

/** The proxy's reply to POST /v1/connectors/openapi/preview. */
export interface SpecPreview {
  ok: boolean;
  title: string;
  server_url: string;
  operations: SpecOperation[];
  skipped: SkippedOperation[];
  error: string | null;
  code: string | null;
  params: Record<string, string> | null;
  detail: string | null;
}

/** graph/messages.payload: the English (with the detail after it), the code, and params only when there are some. */
function failure(code: MessageCode, params: Record<string, string> = {}, detail = ''): Pick<SpecPreview, 'error' | 'code' | 'params' | 'detail'> {
  return {
    error: messageText(code, params) + (detail ? `: ${detail}` : ''),
    code,
    params: Object.keys(params).length ? params : null,
    detail: detail || null,
  };
}

const coded = (e: ConnectorError) => ({ error: e.message, code: e.code, params: Object.keys(e.params).length ? e.params : null, detail: null });
const refused = (fields: Pick<SpecPreview, 'error' | 'code' | 'params' | 'detail'>): SpecPreview => ({ ok: false, title: '', server_url: '', operations: [], skipped: [], ...fields });

/** What the proxy relays when the retrieval server answers 500: pydantic or the JSON encoder refused the reply. */
const serviceFailed = () => refused(failure('CONNECTOR_SERVICE_FAILED', { status: '500 Internal Server Error' }));

/** In `u` mode a paired surrogate is one code point, so this finds only unpaired ones. */
const LONE_SURROGATE = /[\u{D800}-\u{DFFF}]/u;

/** Whether the JSON encoder would refuse this reply: it can't write half a surrogate pair as UTF-8. */
function unencodable(value: unknown): boolean {
  if (typeof value === 'string') return LONE_SURROGATE.test(value);
  if (Array.isArray(value)) return value.some(unencodable);
  if (typeof value === 'object' && value !== null) return Object.entries(value).some(([k, v]) => unencodable(k) || unencodable(v));
  return false;
}

function asOperation(record: PyDict): SpecOperation {
  return {
    name: record.get('name') as string,
    description: record.get('description') as string,
    method: record.get('method') as string,
    path: record.get('path') as string,
    parameters: toJs(record.get('parameters')!),
    request: toJs(record.get('request')!),
    responseTransform: toJs(record.get('responseTransform')!),
    warnings: record.get('warnings') as string[],
  };
}

/**
 * Reads the API description at `specUrl` and answers what the proxy answers for
 * POST /v1/connectors/openapi/preview. Writes nothing. Throws a ConnectorError (a 400) only
 * when `specUrl` is blank; every other failure is `ok: false` with a coded message.
 */
export async function previewSpec(specUrl: string, deps: FetchDeps): Promise<SpecPreview> {
  const url = ktTrim(specUrl);
  if (!url) throw new ConnectorError('CONNECTOR_SPEC_URL_MISSING');
  let response: SafeResponse;
  try {
    response = await safeRequest({
      method: 'GET',
      url,
      headers: new Map([['Accept', 'application/json, application/yaml, text/yaml, */*']]),
      timeoutMs: SPEC_TIMEOUT_MS,
      maxBytes: MAX_SPEC_BYTES,
    }, deps);
  } catch (e) {
    if (e instanceof UnsafeRequestError) return refused(coded(e));
    return refused(failure('CONNECTOR_PREVIEW_FETCH_FAILED', {}, e instanceof Error ? e.message : ''));
  }
  if (!response.ok) return refused(failure('CONNECTOR_PREVIEW_HTTP_STATUS', { status: String(response.status) }));
  if (response.truncated) return refused(failure('CONNECTOR_PREVIEW_TOO_LARGE'));

  let parsed: Parsed;
  try {
    parsed = operationsFromSpec(parseSpecText(response.text));
  } catch (e) {
    if (e instanceof SpecError) return refused(coded(e));
    return refused(failure('CONNECTOR_PREVIEW_UNREADABLE'));
  }
  if (parsed.skipped.some((s) => typeof s.operationId !== 'string')) return serviceFailed();
  let operations: SpecOperation[];
  try {
    operations = parsed.operations.map(asOperation);
  } catch {
    return serviceFailed();
  }
  const skipped = parsed.skipped.map((s) => ({ operationId: s.operationId as string, reason: s.reason }));
  const reply: SpecPreview = operations.length
    ? { ok: true, title: parsed.title, server_url: parsed.serverUrl, operations, skipped, error: null, code: null, params: null, detail: null }
    : { ...refused(failure('CONNECTOR_PREVIEW_NO_OPERATIONS')), title: parsed.title, server_url: parsed.serverUrl, skipped };
  return unencodable(reply) ? serviceFailed() : reply;
}

// The proxy's import (ConnectorsService.importOpenApi).

/** One of the operations the person ticked, sent back as preview returned it. */
export interface ImportedOperation {
  name: string;
  description?: string;
  method?: string;
  path?: string;
  parameters?: unknown;
  request?: unknown;
  responseTransform?: unknown;
  warnings?: string[];
}

/** A saved operation: the proxy's CustomerTool draft, its JSON fields as JSON text. */
export interface ConnectorToolRow {
  name: string;
  description: string;
  parameters: string;
  provider: 'http';
  request: string;
  credentialRef: string;
  responseTransform: string;
  discoveredTools: string;
  status: 'draft';
  origin: 'openapi';
  originRef: string;
  lastDryRunAt: string;
}

export interface ImportedConnector {
  /** slugFor(specUrl): the connector's id, the same in every process. */
  connectorId: string;
  label: string;
  ref: string;
  credentialRef: string;
  rows: ConnectorToolRow[];
}

const OPERATION_FIELDS = new Set(['name', 'description', 'method', 'path', 'parameters', 'request', 'responseTransform', 'warnings']);

/** kotlinx's reading of one ConnectorOperation (lenient, unknown keys refused): INVALID_REQUEST_FORMAT where it would fail. */
function readOperation(value: unknown): Required<Omit<ImportedOperation, 'warnings'>> {
  const malformed = () => new ConnectorError('INVALID_REQUEST_FORMAT');
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw malformed();
  const o = value as Record<string, unknown>;
  if (Object.keys(o).some((k) => !OPERATION_FIELDS.has(k))) throw malformed();
  const text = (key: string, fallback: string | null) => {
    if (!Object.hasOwn(o, key)) {
      if (fallback === null) throw malformed();
      return fallback;
    }
    const v = o[key];
    if (typeof v === 'string') return v;
    if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    throw malformed();
  };
  if (Object.hasOwn(o, 'warnings') && (!Array.isArray(o.warnings) || o.warnings.some((w) => !['string', 'number', 'boolean'].includes(typeof w)))) throw malformed();
  return {
    name: text('name', null),
    description: text('description', ''),
    method: text('method', ''),
    path: text('path', ''),
    parameters: o.parameters ?? null,
    request: o.request ?? null,
    responseTransform: o.responseTransform ?? null,
  };
}

function labelOf(operation: { name: string; method: string; path: string }): string {
  const name = ktTrim(operation.name);
  const where = [ktTrim(operation.method), ktTrim(operation.path)].filter((part) => part !== '').join(' ');
  if (name && where) return `${name} (${where})`;
  return name || where || '(unnamed operation)';
}

const jsonText = (value: unknown) => (value === null || value === undefined ? '' : JSON.stringify(value));

/**
 * The ticked operations as the rows the proxy's import would save, validated as it validates
 * them: all or nothing, so one bad operation refuses the lot with a ConnectorError naming each
 * one that failed. Pure: it writes nothing.
 */
export function importOperations(specUrl: string, credentialRef: string, operations: unknown): ImportedConnector {
  if (operations !== undefined && !Array.isArray(operations)) throw new ConnectorError('INVALID_REQUEST_FORMAT');
  const read = ((operations as unknown[] | undefined) ?? []).map(readOperation);
  const ref = ktTrim(specUrl);
  if (!ref) throw new ConnectorError('CONNECTOR_IMPORT_SPEC_URL_MISSING');
  if (!read.length) throw new ConnectorError('CONNECTOR_IMPORT_NOTHING_SELECTED');
  if (read.length > MAX_IMPORTED_OPERATIONS) {
    throw new ConnectorError('CONNECTOR_IMPORT_TOO_MANY_OPERATIONS', { count: String(read.length), max: String(MAX_IMPORTED_OPERATIONS) });
  }
  const counts = new Map<string, number>();
  for (const op of read) counts.set(ktTrim(op.name), (counts.get(ktTrim(op.name)) ?? 0) + 1);
  const duplicates = [...counts].filter(([, n]) => n > 1).map(([name]) => name).sort();
  if (duplicates.length) throw new ConnectorError('CONNECTOR_IMPORT_DUPLICATE_NAMES', { names: duplicates.join(', ') });

  const credential = ktTrim(credentialRef);
  const rows: ConnectorToolRow[] = read.map((op) => ({
    name: ktTrim(op.name),
    description: ktTrim(op.description),
    parameters: jsonText(op.parameters),
    provider: 'http',
    request: jsonText(op.request),
    credentialRef: credential,
    responseTransform: jsonText(op.responseTransform),
    discoveredTools: '',
    status: 'draft',
    origin: 'openapi',
    originRef: ref,
    lastDryRunAt: '',
  }));
  const failures: string[] = [];
  read.forEach((op, i) => {
    try {
      validateDraft({ ...rows[i], parameters: op.parameters, request: op.request, responseTransform: op.responseTransform });
    } catch (e) {
      if (!(e instanceof ConnectorError)) throw e;
      failures.push(`${labelOf(op)} — ${e.message}`);
    }
  });
  if (failures.length) {
    throw new ConnectorError(read.length === 1 ? 'CONNECTOR_IMPORT_OPERATION_INVALID' : 'CONNECTOR_IMPORT_OPERATIONS_INVALID', {
      failed: String(failures.length),
      total: String(read.length),
      failures: failures.join(' '),
    });
  }
  return { connectorId: slugFor(ref), label: ktTrim(labelFor(ref)) ? labelFor(ref) : ref, ref, credentialRef: credential, rows };
}

/** ConnectorsService.slugFor: a readable slug of the URL plus a short digest of all of it. */
export function slugFor(ref: string): string {
  const trimmed = ktTrim(ref);
  const at = trimmed.indexOf('://');
  const withoutScheme = at >= 0 ? trimmed.slice(at + 3) : trimmed;
  const readable = withoutScheme.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/^-+|-+$/g, '');
  const digest = crypto.createHash('sha256').update(trimmed, 'utf8').digest().subarray(0, 4).toString('hex');
  return readable ? `${readable}-${digest}` : `spec-${digest}`;
}

/** ConnectorsService.labelFor: the URL's host, for a label a person reads. */
export function labelFor(ref: string): string {
  const trimmed = ktTrim(ref);
  const at = trimmed.indexOf('://');
  const afterScheme = at >= 0 ? trimmed.slice(at + 3) : trimmed;
  const authority = afterScheme.split('/')[0];
  const host = authority.slice(authority.indexOf('@') + 1).split(':')[0];
  return host.startsWith('www.') ? host.slice(4) : host;
}
