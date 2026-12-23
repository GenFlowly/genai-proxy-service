import type { McpServerRef } from '../../store/buildStore';
import { FACADE_CODES, type Feature, type HostIdentity } from '../types';
import { refusalError } from '../orchestrator/messages';
import { CODING_AGENT_NODE_TYPE, type AgentSpec } from './agents';

/**
 * What a turn needs our server for, if anything (UA-454, design rule 16): the first thing found,
 * in this order. Any step that isn't a Coding agent step (an LLM, memory, human check, tools, web
 * search or flow step) runs on the server: `steps`. A coding preference that allows a remote
 * connector this Mac doesn't hold (`holds`, P-UA-41) calls our server through the MCP bridge:
 * `connectors`. An attachment lives in the server's store: `attachments`. Null when the Mac can run
 * the whole turn.
 */
export function needsServer(
  agent: Pick<AgentSpec, 'nodes'>,
  context: { mcpServers?: McpServerRef[] | null; attachments?: unknown[] | null } = {},
  holds: (connectorId: string) => boolean = () => false,
): Feature | null {
  if (agent.nodes.some((node) => node.nodeType !== CODING_AGENT_NODE_TYPE)) return 'steps';
  if ((context.mcpServers ?? []).some((server) => server.kind === 'connector' && !holds(server.id))) return 'connectors';
  if ((context.attachments ?? []).length) return 'attachments';
  return null;
}

/**
 * The sentinel a local handler returns when the request is the server's to answer: a Response
 * with status FORWARD_STATUS and the FORWARD_HEADER, which the facade core translates into a
 * forward of the original request. It never reaches the page.
 */
export const FORWARD_STATUS = 599;
export const FORWARD_HEADER = 'x-facade-forward';

export function forward(): Response {
  return new Response(null, { status: FORWARD_STATUS, headers: { [FORWARD_HEADER]: '1' } });
}

export function isForward(response: Response): boolean {
  return response.status === FORWARD_STATUS && response.headers.get(FORWARD_HEADER) === '1';
}

/**
 * The refusal of a turn the Mac can't run (design rule 16): under `local` the account is needed
 * (401, LOGIN_REQUIRED), under `cached` the server is (503, OFFLINE); each names the feature. The
 * body is the `done` frame with status error, carrying the message both as the frame does (`m`,
 * `c`, `p`) and as the proxy's ErrorResponse does (`error`, `code`, `params`), so the page's
 * stream reader and its error reader both find the code. Nothing is written before it is sent.
 */
export function refuseServerNeed(identity: Extract<HostIdentity, { mode: 'local' | 'cached' }>, feature: Feature): Response {
  const code = identity.mode === 'local' ? FACADE_CODES.LOGIN_REQUIRED : FACADE_CODES.OFFLINE;
  const status = identity.mode === 'local' ? 401 : 503;
  const message = refusalError(code, feature);
  const body = { t: 'done', status: 'error', m: message.error, c: code, p: { feature }, error: message.error, code, params: { feature } };
  return new Response(`${JSON.stringify(body)}\n`, { status, headers: { 'content-type': 'application/json' } });
}
