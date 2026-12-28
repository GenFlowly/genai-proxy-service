import { ConnectorCallError } from './mcpRemote';
import { ConnectorError } from './messages';
import { fromJs, get, head, isDict, or, parseInt10, PyDict, PyError, PyValue, strip, toJs, truthy, typeName } from './py';
import { dumps, JsonDecodeError, loads } from './pyJson';
import { ALLOWED_METHODS, FetchDeps, RequestFailed, safeRequest, SafeResponse, UnsafeRequestError, urlsplit } from './safeClient';
import { argNames, hasPlaceholder, render, renderBody, renderMapping, TemplateError, Values } from './template';

/**
 * Runs one imported API operation the way the cloud's HttpTool does
 * (retrieval-server graph_tools/providers/http_tool.py), so a tool answers the model with the
 * same text whether the Mac or the cloud made the call. The destination's scheme and host are
 * fixed when the tool is defined and checked again after rendering, so no argument can move it.
 * A key reaches only the request: no message this returns or throws quotes one.
 */

const DEFAULT_MAX_CHARS = 8000;
const MAX_MAX_CHARS = 32000;
const BODY_TYPES = new Set(['json', 'form']);

/** A stored operation: the proxy's CustomerTool fields, each JSON field a string or already an object. */
export interface OperationRow {
  name: string;
  description: string;
  parameters: unknown;
  request: unknown;
  responseTransform: unknown;
  credentialRef?: string;
}

/** The record is no tool the cloud would offer: it drops such a record rather than bind it. */
export class ToolDefinitionError extends ConnectorError {}

function asDict(value: PyValue, field: string): PyDict {
  if (value === null || value === '') return new Map();
  let parsed: PyValue = value;
  if (typeof value === 'string') {
    try {
      parsed = loads(value);
    } catch (e) {
      if (e instanceof JsonDecodeError) throw new ToolDefinitionError('TOOL_DEFINITION_FIELD_NOT_JSON', { field });
      throw e;
    }
  }
  if (!isDict(parsed)) throw new ToolDefinitionError('TOOL_DEFINITION_FIELD_NOT_AN_OBJECT', { field });
  return parsed;
}

/** urllib.parse.urlunsplit. */
function urlunsplit(scheme: string, netloc: string, path: string, query: string): string {
  let url = path;
  if (netloc || scheme === 'https' || url.startsWith('//')) {
    if (url && !url.startsWith('/')) url = `/${url}`;
    url = `//${netloc}${url}`;
  }
  if (scheme) url = `${scheme}:${url}`;
  if (query) url = `${url}?${query}`;
  return url;
}

function pinOrigin(template: PyValue): { origin: string; remainder: string } {
  if (!truthy(template) || typeof template !== 'string') throw new ToolDefinitionError('TOOL_DEFINITION_URL_REQUIRED');
  const parts = urlsplit(template);
  if (parts.scheme !== 'https') throw new ToolDefinitionError('TOOL_DEFINITION_URL_NOT_HTTPS');
  if (!parts.netloc) throw new ToolDefinitionError('TOOL_DEFINITION_URL_NO_HOST');
  if (hasPlaceholder(parts.scheme) || hasPlaceholder(parts.netloc)) throw new ToolDefinitionError('TOOL_DEFINITION_URL_TEMPLATED_ORIGIN');
  return { origin: urlunsplit(parts.scheme, parts.netloc, '', ''), remainder: urlunsplit('', '', parts.path, parts.query) };
}

const upper = (value: PyValue, fallback: string) => {
  const v = or(value, fallback);
  if (typeof v !== 'string') throw new PyError(`'${typeName(v)}' object has no attribute 'upper'`);
  return v.toUpperCase();
};

const lower = (value: PyValue, fallback: string) => {
  const v = or(value, fallback);
  if (typeof v !== 'string') throw new PyError(`'${typeName(v)}' object has no attribute 'lower'`);
  return v.toLowerCase();
};

/** Python's int() of a transform's maxChars, or null where it raises a TypeError or ValueError. */
function pyInt(value: PyValue): number | null {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (typeof value === 'number') {
    if (Number.isNaN(value)) return null;
    if (!Number.isFinite(value)) throw new PyError('cannot convert float infinity to integer');
    return Math.trunc(value);
  }
  if (typeof value === 'string') {
    const n = parseInt10(value);
    return n === null ? null : Number(n);
  }
  return null;
}

/** The record as HttpTool.__init__ reads it; it throws where the cloud would drop the record. */
class HttpTool {
  readonly name: string;
  readonly description: string;
  readonly parameters: PyDict;
  readonly credentialRef: string | null;
  readonly method: string;
  readonly origin: string;
  readonly pathTemplate: string;
  readonly headerTemplates: PyValue;
  readonly queryTemplates: PyValue;
  readonly bodyTemplate: PyValue;
  readonly bodyType: string;
  readonly responseMode: string;
  readonly responsePath: PyValue;
  readonly maxChars: number;

  constructor(record: PyDict) {
    const name = strip(or(get(record, 'name'), ''));
    if (!name) throw new ToolDefinitionError('TOOL_DEFINITION_NAME_REQUIRED');
    const description = strip(or(get(record, 'description'), ''));
    if (!description) throw new ToolDefinitionError('TOOL_DEFINITION_NO_DESCRIPTION', { name });
    this.name = name;
    this.description = description;
    const parameters = asDict(get(record, 'parameters'), 'parameters');
    if (get(parameters, 'type') !== 'object') throw new ToolDefinitionError('TOOL_DEFINITION_PARAMETERS_NOT_A_SCHEMA');
    if (!isDict(get(parameters, 'properties'))) throw new ToolDefinitionError('TOOL_DEFINITION_PROPERTIES_NOT_AN_OBJECT');
    this.parameters = parameters;
    this.credentialRef = strip(or(get(record, 'credentialRef'), '')) || null;

    const request = asDict(get(record, 'request'), 'request');
    this.method = upper(get(request, 'method'), 'GET');
    if (!ALLOWED_METHODS.has(this.method)) throw new ToolDefinitionError('TOOL_DEFINITION_METHOD_NOT_ALLOWED', { method: this.method, name });
    const { origin, remainder } = pinOrigin(get(request, 'url'));
    this.origin = origin;
    this.pathTemplate = remainder;
    this.headerTemplates = or(get(request, 'headers'), new Map());
    this.queryTemplates = or(get(request, 'query'), new Map());
    this.bodyTemplate = get(request, 'body');
    this.bodyType = lower(get(request, 'bodyType'), 'json');
    if (!BODY_TYPES.has(this.bodyType)) throw new ToolDefinitionError('TOOL_DEFINITION_BODY_TYPE_INVALID', { name, bodyType: this.bodyType });

    const transform = asDict(get(record, 'responseTransform'), 'responseTransform');
    this.responseMode = lower(get(transform, 'mode'), 'text');
    if (!['text', 'json', 'json_path'].includes(this.responseMode)) throw new ToolDefinitionError('TOOL_DEFINITION_RESPONSE_MODE_INVALID', { name, mode: this.responseMode });
    this.responsePath = or(get(transform, 'path'), '');
    if (this.responseMode === 'json_path' && !truthy(this.responsePath)) throw new ToolDefinitionError('TOOL_DEFINITION_JSON_PATH_MISSING', { name });
    const maxChars = pyInt(or(get(transform, 'maxChars'), BigInt(DEFAULT_MAX_CHARS))) ?? DEFAULT_MAX_CHARS;
    this.maxChars = Math.max(100, Math.min(maxChars, MAX_MAX_CHARS));

    this.verifyArgumentReferences();
  }

  private verifyArgumentReferences(): void {
    const declared = new Set([...(get(this.parameters, 'properties') as PyDict).keys()]);
    const referenced = new Set<string>(argNames(this.pathTemplate));
    for (const templates of [this.headerTemplates, this.queryTemplates]) {
      if (!isDict(templates)) throw new PyError(`'${typeName(templates)}' object has no attribute 'values'`);
      for (const text of templates.values()) if (typeof text === 'string') for (const n of argNames(text)) referenced.add(n);
    }
    const walk = (body: PyValue) => {
      if (typeof body === 'string') for (const n of argNames(body)) referenced.add(n);
      else if (isDict(body)) for (const value of body.values()) walk(value);
      else if (Array.isArray(body)) body.forEach(walk);
    };
    walk(this.bodyTemplate);
    const unknown = [...referenced].filter((n) => !declared.has(n)).sort();
    if (unknown.length) throw new ToolDefinitionError('TOOL_DEFINITION_UNDECLARED_ARGUMENTS', { arguments: unknown.join(', '), name: this.name });
  }

  buildRequest(args: Values, credentials: Values) {
    const path = render(this.pathTemplate, args, credentials, true);
    const url = this.origin + (path.startsWith('/') || !path ? path : `/${path}`);
    const assembled = urlsplit(url);
    if (urlunsplit(assembled.scheme, assembled.netloc, '', '') !== this.origin) throw new TemplateError('TEMPLATE_DESTINATION_MOVED');
    return {
      method: this.method,
      url,
      headers: renderMapping(this.headerTemplates, args, credentials),
      query: renderMapping(this.queryTemplates, args, credentials),
      body: renderBody(this.bodyTemplate, args, credentials),
    };
  }

  transformResponse(response: SafeResponse): string {
    const suffix = (cut: boolean) => (cut || response.truncated ? '\n\n[truncated]' : '');
    if (this.responseMode === 'text') {
      const text = head(response.text, this.maxChars);
      return text + suffix(text !== response.text);
    }
    let data: PyValue;
    try {
      data = strip(response.text) ? loads(response.text) : null;
    } catch (e) {
      if (!(e instanceof JsonDecodeError)) throw e;
      const text = head(response.text, this.maxChars);
      return `The response was not valid JSON. Raw body:\n${text}${text !== response.text ? '\n\n[truncated]' : ''}`;
    }
    if (this.responseMode === 'json_path') {
      const value = walkPath(data, this.responsePath);
      if (value === null) return `The response did not contain '${this.responsePath}'. The call succeeded but returned nothing at that location.`;
      data = value;
    }
    const rendered = typeof data === 'string' ? data : dumps(data, { indent: 2 });
    const text = head(rendered, this.maxChars);
    return text + suffix(text !== rendered);
  }
}

/** http_tool._walk_path: a dotted path; integer segments index lists, from the end when negative. */
function walkPath(data: PyValue, path: PyValue): PyValue {
  if (typeof path !== 'string') throw new PyError(`'${typeName(path)}' object has no attribute 'split'`);
  let current = data;
  for (const segment of path.split('.')) {
    if (segment === '') continue;
    if (Array.isArray(current)) {
      const n = parseInt10(segment);
      if (n === null) return null;
      const i = Number(n) < 0 ? current.length + Number(n) : Number(n);
      if (i < 0 || i >= current.length) return null;
      current = current[i];
    } else if (isDict(current)) {
      if (!current.has(segment)) return null;
      current = current.get(segment)!;
    } else return null;
  }
  return current;
}

function toolFor(row: OperationRow): HttpTool {
  return new HttpTool(fromJs(row) as PyDict);
}

/**
 * Throws a ToolDefinitionError (or another Error) when the cloud would drop this record instead
 * of offering it to the model; otherwise returns what the model is told about the tool.
 */
export function checkOperation(row: OperationRow): { name: string; description: string; inputSchema: unknown } {
  const tool = toolFor(row);
  return { name: tool.name, description: tool.description, inputSchema: toJs(tool.parameters) };
}

/**
 * The text the model reads for one call of `row` with `args`, as the cloud's HttpTool.run
 * returns it. `credentials` are the stored values for `row.credentialRef` (null when none are
 * stored). Throws when the row is no tool the cloud would bind (see checkOperation), and the
 * ConnectorCallError of a `permit` that refused.
 */
export async function runOperation(row: OperationRow, args: unknown, credentials: Record<string, string> | null | undefined, deps: FetchDeps): Promise<string> {
  const tool = toolFor(row);
  const secrets = tool.credentialRef ? (fromJs(credentials ?? {}) as PyDict) : new Map<string, PyValue>();
  if (tool.credentialRef && !secrets.size) {
    return `'${tool.name}' is not connected yet — no credentials are stored for it. Tell the user to connect it in Settings, then try again.`;
  }
  const callArgs = fromJs(args ?? {});
  try {
    let prepared: ReturnType<HttpTool['buildRequest']>;
    try {
      prepared = tool.buildRequest(isDict(callArgs) ? callArgs : new Map(), secrets as Values);
    } catch (e) {
      if (e instanceof TemplateError || e instanceof ToolDefinitionError) return `Could not build the request for '${tool.name}': ${e.message}`;
      throw e;
    }
    let response: SafeResponse;
    try {
      response = await safeRequest({
        method: prepared.method,
        url: prepared.url,
        headers: prepared.headers,
        params: prepared.query,
        jsonBody: tool.bodyType === 'json' ? prepared.body : null,
        formBody: tool.bodyType === 'form' ? prepared.body : null,
      }, deps);
    } catch (e) {
      if (e instanceof ConnectorCallError) throw e;
      if (e instanceof UnsafeRequestError) return `'${tool.name}' could not be called: ${e.message}`;
      return `'${tool.name}' failed to reach ${tool.origin}. Try again, or answer without it and say the call did not go through.`;
    }
    if (!response.ok) return `'${tool.name}' returned HTTP ${response.status}.\n${head(response.text, 1000)}`;
    return tool.transformResponse(response);
  } catch (e) {
    if (e instanceof ConnectorCallError) throw e;
    const detail = e instanceof PyError || e instanceof RequestFailed ? e.message : '';
    return `Error executing ${tool.name}: ${detail || (e instanceof Error ? e.name : 'Error')}`;
  }
}
