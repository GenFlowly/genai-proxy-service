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
  INVALID_REQUEST: { code: 'INVALID_REQUEST', english: 'Invalid request' },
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
  LOCAL_MCP_SERVER_ARG_SECRET: { code: 'LOCAL_MCP_SERVER_ARG_SECRET', english: 'That argument looks like a key. Add a secret name for it instead.' },
  CONNECTOR_SPEC_URL_MISSING: { code: 'CONNECTOR_SPEC_URL_MISSING', english: "Paste the API's OpenAPI document url to see what it offers." },
  CONNECTOR_IMPORT_SPEC_URL_MISSING: { code: 'CONNECTOR_IMPORT_SPEC_URL_MISSING', english: 'The import is missing the spec url the operations came from.' },
  CONNECTOR_IMPORT_NOTHING_SELECTED: { code: 'CONNECTOR_IMPORT_NOTHING_SELECTED', english: 'No operations were selected, so there is nothing to import.' },
  CONNECTOR_IMPORT_TOO_MANY_OPERATIONS: { code: 'CONNECTOR_IMPORT_TOO_MANY_OPERATIONS', english: "You selected {count} operations; at most {max} can be imported at once. Every tool's description is placed in the model's context, so a long list costs the agent more than it gives it." },
  CONNECTOR_IMPORT_DUPLICATE_NAMES: { code: 'CONNECTOR_IMPORT_DUPLICATE_NAMES', english: 'Nothing was imported: these tool names appear more than once in the selection — {names}. Each tool needs its own name.' },
  CONNECTOR_MCP_URL_MISSING: { code: 'CONNECTOR_MCP_URL_MISSING', english: "Paste the MCP server's url to see the tools it offers." },
  CONNECTOR_MCP_CONNECT_URL_MISSING: { code: 'CONNECTOR_MCP_CONNECT_URL_MISSING', english: "Paste the MCP server's url before connecting it." },
  CONNECTOR_MCP_NO_TOOLS_APPROVED: { code: 'CONNECTOR_MCP_NO_TOOLS_APPROVED', english: "Approve at least one of the server's tools before connecting it — a server with an empty list would give the agent nothing." },
  CONNECTOR_NAME_TAKEN: { code: 'CONNECTOR_NAME_TAKEN', english: "Too many connectors are already named like '{name}'. Give this one a different name." },
  CONNECTOR_SERVICE_UNREACHABLE: { code: 'CONNECTOR_SERVICE_UNREACHABLE', english: 'The connector service is unreachable right now. Please try again.' },
  CONNECTOR_NOT_FOUND: { code: 'CONNECTOR_NOT_FOUND', english: "Connector '{id}' not found. It may already have been disconnected." },
  CONNECTOR_HEADER_PLAIN_TEXT_KEY: { code: 'CONNECTOR_HEADER_PLAIN_TEXT_KEY', english: "Header '{header}' would send a key in plain text. Save the key once under a credential name, then write the header as \"Bearer {credentialExample}\" so the value never travels with this request." },
  AGENT_GRAPH_NOT_FOUND: { code: 'AGENT_GRAPH_NOT_FOUND', english: "Agent (graph) '{graphId}' not found." },
  AGENT_NAME_BLANK: { code: 'AGENT_NAME_BLANK', english: 'name must not be blank' },
  AGENT_NODES_EMPTY: { code: 'AGENT_NODES_EMPTY', english: 'A graph needs at least one node.' },
  AGENT_TEMP_ID_INVALID: { code: 'AGENT_TEMP_ID_INVALID', english: "tempId '{tempId}' is invalid — use only letters, digits, '-' and '_'." },
  AGENT_TEMP_ID_RESERVED: { code: 'AGENT_TEMP_ID_RESERVED', english: "tempId must not be '__end__'." },
  AGENT_TEMP_ID_DUPLICATE: { code: 'AGENT_TEMP_ID_DUPLICATE', english: "Duplicate tempId '{tempId}'." },
  AGENT_NODE_TYPE_MISSING: { code: 'AGENT_NODE_TYPE_MISSING', english: "Node '{tempId}' is missing nodeType." },
  AGENT_NODE_NAME_MISSING: { code: 'AGENT_NODE_NAME_MISSING', english: "Node '{tempId}' is missing a name." },
  AGENT_NODE_TYPE_UNKNOWN: { code: 'AGENT_NODE_TYPE_UNKNOWN', english: "Node '{node}' has unknown node type '{nodeType}'. Allowed types: {allowed}." },
  AGENT_REMOVE_NODE_NOT_IN_GRAPH: { code: 'AGENT_REMOVE_NODE_NOT_IN_GRAPH', english: "removeNodeIds: node '{nodeId}' is not part of graph '{graphId}'." },
  AGENT_ADD_NODE_TEMP_ID_TAKEN: { code: 'AGENT_ADD_NODE_TEMP_ID_TAKEN', english: "addNodes: tempId '{tempId}' collides with an existing nodeId." },
  AGENT_NODE_REMOVED_AND_PATCHED: { code: 'AGENT_NODE_REMOVED_AND_PATCHED', english: "Node '{nodeId}' is being removed and patched in the same request." },
  AGENT_NODE_NOT_IN_GRAPH: { code: 'AGENT_NODE_NOT_IN_GRAPH', english: "Node '{nodeId}' is not part of graph '{graphId}'." },
  AGENT_SPEC_FORMAT_INVALID: { code: 'AGENT_SPEC_FORMAT_INVALID', english: 'format is yaml or json.' },
  INSTRUCTION_NOT_FOUND: { code: 'INSTRUCTION_NOT_FOUND', english: 'Instruction not found' },
  INSTRUCTION_VERSION_NOT_FOUND: { code: 'INSTRUCTION_VERSION_NOT_FOUND', english: 'Instruction version not found' },
  INSTRUCTION_ID_OR_VERSION_INVALID: { code: 'INSTRUCTION_ID_OR_VERSION_INVALID', english: 'Missing or invalid instructionId/version' },
  INSTRUCTION_DELETE_FORBIDDEN: { code: 'INSTRUCTION_DELETE_FORBIDDEN', english: 'You do not have permission to delete this instruction' },
  INSTRUCTION_TEXT_BLANK: { code: 'INSTRUCTION_TEXT_BLANK', english: 'An instruction needs some text.' },
  INSTRUCTION_HAS_PARTS: { code: 'INSTRUCTION_HAS_PARTS', english: 'This instruction has parts, so it can only be saved with its blocks. Update the app to change it.' },
  INSTRUCTION_NEW_PART_EMPTY: { code: 'INSTRUCTION_NEW_PART_EMPTY', english: 'A new part needs a name and some text before you commit.' },
  INSTRUCTION_PART_DUPLICATE: { code: 'INSTRUCTION_PART_DUPLICATE', english: 'An instruction can hold each part only once.' },
  PART_NOT_FOUND: { code: 'PART_NOT_FOUND', english: 'The part "{name}" doesn\'t exist any more, or you can\'t see it.' },
  PART_VERSION_NOT_FOUND: { code: 'PART_VERSION_NOT_FOUND', english: 'The part "{name}" has no version {version}.' },
  PART_IN_USE: { code: 'PART_IN_USE', english: 'Instructions still use this part, so it can\'t be deleted: {names}.' },
  PART_DELETE_FORBIDDEN: { code: 'PART_DELETE_FORBIDDEN', english: 'Only the person who made a part can delete it.' },
  PART_NAME_BLANK: { code: 'PART_NAME_BLANK', english: 'A part needs a name.' },
  PART_NAME_TOO_LONG: { code: 'PART_NAME_TOO_LONG', english: 'A part\'s name can be at most {max} characters.' },
  PART_TEXT_BLANK: { code: 'PART_TEXT_BLANK', english: 'A part needs some text.' },
  PART_TEXT_TOO_LONG: { code: 'PART_TEXT_TOO_LONG', english: 'A part\'s text can be at most {max} characters.' },
  PART_SCOPE_UNKNOWN: { code: 'PART_SCOPE_UNKNOWN', english: 'Unknown list of parts: \'{scope}\'. Use mine, shared, library or all.' },
  VERSION_ITEM_NOT_FOUND: { code: 'VERSION_ITEM_NOT_FOUND', english: "That item doesn't exist, or you can't see it." },
  VERSION_NOT_FOUND: { code: 'VERSION_NOT_FOUND', english: "Version {version} doesn't exist." },
  VERSION_NOT_EDITABLE: { code: 'VERSION_NOT_EDITABLE', english: "You can only read this item, so you can't change it." },
  VERSION_DRAFT_INVALID: { code: 'VERSION_DRAFT_INVALID', english: "The draft can't be read: {problem}" },
  VERSION_NOTHING_TO_COMMIT: { code: 'VERSION_NOTHING_TO_COMMIT', english: "There's nothing to commit: you have no changes since v{version}." },
  VERSION_CHANGED_SINCE_DRAFT: { code: 'VERSION_CHANGED_SINCE_DRAFT', english: 'v{current} was committed after your draft started from v{base}. Restore v{current} or discard your draft to continue.' },
  VERSION_DRAFT_CHANGED: { code: 'VERSION_DRAFT_CHANGED', english: 'Your draft was saved somewhere else since you opened it. Reload to see it.' },
  VERSION_MESSAGE_TOO_LONG: { code: 'VERSION_MESSAGE_TOO_LONG', english: 'A commit message can be at most {max} characters.' },
  LOGIN_REQUIRED: { code: 'LOGIN_REQUIRED', english: 'Sign in to use {feature}.' },
  OFFLINE: { code: 'OFFLINE', english: "Unbiase AI can't be reached right now, and {feature} needs it." },
  NOT_IMPLEMENTED_LOCALLY: { code: 'NOT_IMPLEMENTED_LOCALLY', english: "This isn't available on this Mac yet." },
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
