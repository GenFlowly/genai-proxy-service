import type { BuildStore } from '../store/buildStore';
import { emptyHandlers as hostEmptyHandlers } from './empties';
import { BUNDLED_PREFIX } from './handlers/agents';
import { buildHandlers, HandlerOptions } from './handlers';
import { refuse } from './handlers/replies';
import type { HandlerRegistry } from './registry';
import type { KnownIds } from './routes';
import type { Handler, RouteParams } from './types';

/**
 * The route table's handler names (routes.ts) that the Build store's handlers (handlers/index.ts)
 * publish under another name: route name to handler name.
 */
export const ROUTE_ALIASES: Readonly<Record<string, string>> = {
  'conversations.pinned': 'conversations.listPinned',
  'conversations.title': 'conversations.setTitle',
  'conversations.read': 'conversations.markRead',
  'conversations.assignProject': 'projects.assign',
  'conversations.unassignProject': 'projects.unassign',
  'projects.conversations': 'projects.listConversations',
  'preferences.set': 'preferences.save',
  'preferences.delete': 'preferences.clear',
  'mcp.tools': 'mcp.setTools',
};

/** The local MCP server routes name the server `:id`; their handlers read `serverId`. */
const SERVER_ID_ROUTES = ['mcp.update', 'mcp.delete', 'mcp.tools'] as const;

/** The handler with one route parameter read under the name it expects. */
function renamingParam(handler: Handler, from: string, to: string): Handler {
  return (request, params) => handler(request, { ...params, [to]: params[from] });
}

/**
 * GET /conversation/:conversationId/messages/:messageId/activity-detail: the full texts of a
 * reply's llm steps. A coding turn on this Mac keeps its activity log on the message and no step
 * texts, so the answer is the proxy's for a reply with no record: 404, which the page reads as
 * "no texts".
 */
const activityDetail: Handler = async (_request, params: RouteParams) =>
  refuse(404, 'CONVERSATION_MESSAGE_NOT_FOUND', { messageId: params.messageId ?? '', conversationId: params.conversationId ?? '' });

/**
 * Registers the Build store's handlers under the names the route table expects (UA-449, UA-450,
 * UA-451): each under its own name, the aliased ones under the route's name, the MCP server routes
 * with their `:id` read as `serverId`. The host's empty answers (empties.ts) fill in what the store's
 * handlers don't cover: the local profile and onboarding, `empties.ok` and `empties.blocks`; where
 * both have a name, the store's wins, since it branches on the path. Returns the names registered.
 */
export function wireBuildHandlers(registry: HandlerRegistry, store: BuildStore, options: HandlerOptions = {}): string[] {
  const built = buildHandlers(store, options);
  const wired: Record<string, Handler> = { ...built };
  for (const [routeName, handlerName] of Object.entries(ROUTE_ALIASES)) {
    const handler = built[handlerName];
    if (!handler) throw new Error(`The route table expects ${routeName}, but no handler is published as ${handlerName}.`);
    wired[routeName] = handler;
    delete wired[handlerName];
  }
  for (const name of SERVER_ID_ROUTES) wired[name] = renamingParam(wired[name], 'id', 'serverId');
  wired['conversations.activityDetail'] = activityDetail;
  for (const [name, handler] of Object.entries(hostEmptyHandlers())) {
    if (!(name in wired) && !registry.has(name)) wired[name] = handler;
  }
  registry.registerAll(wired);
  return Object.keys(wired).sort();
}

/**
 * What the Build store holds, for the route table's signed-in branching: a conversation, project or
 * agent is known when the request's partition has it (a bundled agent is always this Mac's). Runs
 * and response messages aren't recorded yet, so they are never known.
 */
export function knownIdsFrom(store: BuildStore): KnownIds {
  return {
    conversation: async (id, request) => !!store.conversation(request.partition, id),
    project: async (id, request) => !!store.project(request.partition, id),
    agent: async (id, request) => id.startsWith(BUNDLED_PREFIX) || !!store.agent(request.partition, id),
    run: async () => false,
    responseMessage: async () => false,
  };
}
