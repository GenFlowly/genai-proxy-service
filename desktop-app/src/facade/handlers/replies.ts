import type { FacadeRequest, RouteParams } from '../types';

/**
 * How a local handler answers: the proxy's shapes, so the page can't tell where an answer came
 * from (design rule 9). A refusal is the proxy's ErrorResponse: `error` (the English text, the
 * message's params filled in), `code` (the message code the apps translate by) and `params`.
 */
export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

export function noContent(): Response {
  return new Response(null, { status: 204 });
}

/** The proxy's `{"status": "success"}` for a mutation. */
export function success(): Response {
  return json({ status: 'success' });
}

/** A server message as the proxy's enums define it: its code and its English with `{param}` holes. */
export interface ServerMessage {
  code: string;
  english: string;
}

/** The messages the local handlers send, copied from the proxy's message enums so the apps translate them as they do the server's. */
export const MESSAGES = {
  MISSING_PARAMETER: { code: 'MISSING_PARAMETER', english: 'Missing {name}' },
  INVALID_REQUEST_FORMAT: { code: 'INVALID_REQUEST_FORMAT', english: 'Invalid request format' },
  ACCESS_DENIED: { code: 'ACCESS_DENIED', english: 'Access denied' },
  FORBIDDEN: { code: 'FORBIDDEN', english: 'Forbidden' },
  CONVERSATION_NOT_FOUND: { code: 'CONVERSATION_NOT_FOUND', english: 'Conversation not found' },
  CONVERSATION_MESSAGE_NOT_FOUND: { code: 'CONVERSATION_MESSAGE_NOT_FOUND', english: 'Message {messageId} not found in conversation {conversationId}' },
  SPACE_INVALID: { code: 'SPACE_INVALID', english: 'Unknown space {space}. Use chat or build.' },
  PROJECT_NOT_FOUND: { code: 'PROJECT_NOT_FOUND', english: 'Project not found' },
  PROJECT_NAME_BLANK: { code: 'PROJECT_NAME_BLANK', english: 'Project name must not be blank' },
  PROJECT_NAME_TOO_LONG: { code: 'PROJECT_NAME_TOO_LONG', english: 'Project name must be at most {max} characters' },
  CODING_PREFERENCE_NOT_FOUND: { code: 'CODING_PREFERENCE_NOT_FOUND', english: 'No coding preference is saved for this {scope}.' },
  CODING_PREFERENCE_SCOPE_INVALID: { code: 'CODING_PREFERENCE_SCOPE_INVALID', english: "'{scope}' isn't a chat, a project or an agent." },
  CODING_PREFERENCE_LEVEL_INVALID: { code: 'CODING_PREFERENCE_LEVEL_INVALID', english: "'{level}' isn't a permission level. Use read, edit or edit_and_run." },
  CODING_MCP_SERVER_KIND_INVALID: { code: 'CODING_MCP_SERVER_KIND_INVALID', english: "'{kind}' isn't a kind of MCP server. Use connector or local." },
  CODING_MCP_SERVER_NOT_FOUND: { code: 'CODING_MCP_SERVER_NOT_FOUND', english: "There's no MCP server '{id}' in your account." },
  LOCAL_MCP_SERVER_NOT_FOUND: { code: 'LOCAL_MCP_SERVER_NOT_FOUND', english: "There's no local MCP server '{id}' in your account." },
  LOCAL_MCP_SERVER_NAME_TAKEN: { code: 'LOCAL_MCP_SERVER_NAME_TAKEN', english: "You already have a local MCP server named '{name}'." },
  LOCAL_MCP_SERVER_NAME_INVALID: { code: 'LOCAL_MCP_SERVER_NAME_INVALID', english: "A local MCP server's name is 1 to 64 characters." },
  LOCAL_MCP_SERVER_COMMAND_INVALID: { code: 'LOCAL_MCP_SERVER_COMMAND_INVALID', english: 'A local MCP server needs the command that starts it, up to 1,000 characters.' },
  LOCAL_MCP_SERVER_ARGS_INVALID: { code: 'LOCAL_MCP_SERVER_ARGS_INVALID', english: 'A local MCP server takes up to 64 arguments, each up to 1,000 characters.' },
  LOCAL_MCP_SERVER_SECRET_NAME_INVALID: { code: 'LOCAL_MCP_SERVER_SECRET_NAME_INVALID', english: 'A secret is listed by its name, like GITHUB_TOKEN: capital letters, digits and _. Its value stays on your Mac.' },
  LOCAL_MCP_SERVER_TOOLS_INVALID: { code: 'LOCAL_MCP_SERVER_TOOLS_INVALID', english: 'A tools report lists up to 500 tools, each with a name.' },
  AGENT_GRAPH_NOT_FOUND: { code: 'AGENT_GRAPH_NOT_FOUND', english: "Agent (graph) '{graphId}' not found." },
} as const satisfies Record<string, ServerMessage>;

export type MessageKey = keyof typeof MESSAGES;

/** The proxy's ErrorResponse for a message, its params filled into the English text. */
export function refuse(status: number, key: MessageKey, params: Record<string, string> = {}): Response {
  const message = MESSAGES[key];
  const error = message.english.replace(/\{(\w+)\}/g, (hole, name: string) => params[name] ?? hole);
  return json({ error, code: message.code, params: Object.keys(params).length ? params : null }, status);
}

/** A route's parameter: from the pattern's parts first, else the query string (`?conversationId=`). */
export function param(request: FacadeRequest, params: RouteParams, name: string): string | null {
  const value = params[name] ?? request.query.get(name);
  return value && value.trim() ? value : null;
}

/** The proxy's page size: 1 to 50, `fallback` when absent or not a number. */
export function pageSizeOf(request: FacadeRequest, fallback: number): number {
  const raw = request.query.get('pageSize');
  const parsed = raw === null ? NaN : Number.parseInt(raw, 10);
  return Math.min(50, Math.max(1, Number.isFinite(parsed) ? parsed : fallback));
}

/** The listing cursor the page sends back (`lastEvaluatedKey`), or null for the first page. */
export function cursorOf(request: FacadeRequest): string | null {
  const value = request.query.get('lastEvaluatedKey') ?? request.query.get('cursor');
  return value && value.trim() ? value : null;
}

/** The request body as an object, or null when it isn't one. */
export async function bodyOf(request: FacadeRequest): Promise<Record<string, unknown> | null> {
  const body = await request.json<unknown>();
  return body && typeof body === 'object' && !Array.isArray(body) ? (body as Record<string, unknown>) : null;
}

export const isString = (value: unknown): value is string => typeof value === 'string';
export const stringList = (value: unknown): string[] | null => (Array.isArray(value) && value.every(isString) ? value : null);
