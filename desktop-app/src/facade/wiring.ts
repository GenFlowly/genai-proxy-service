import type { BuildStore } from '../store/buildStore';
import { emptyHandlers as hostEmptyHandlers } from './empties';
import { BUNDLED_PREFIX } from './handlers/agents';
import { buildHandlers, HandlerOptions } from './handlers';
import { generateHandlers } from './handlers/generate';
import { jobHandlers } from './handlers/jobs';
import { refuse } from './handlers/replies';
import { runHandlers } from './handlers/runs';
import type { LocalOrchestrator } from './orchestrator/orchestrator';
import type { HandlerRegistry } from './registry';
import { ENGINE_APP_HANDLERS, KnownIds } from './routes';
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

export interface WiringOptions extends HandlerOptions {
  /**
   * The local runs (UA-452 to UA-455): with an orchestrator the generate, run and job routes are
   * answered here, Try it runs through it and a history read mid-run shows the run in flight.
   */
  orchestrator?: LocalOrchestrator;
  /**
   * The engine sidecar's relay (UA-610): given, the sidecar answers the page's calls, and only the
   * handlers of what it leaves to the app (routes.ts ENGINE_APP_HANDLERS) are registered; the route
   * table's `engine.relay` lines answer with it. Left out, every handler is (no engine runs).
   */
  engine?: Handler;
}

/**
 * Registers the Build store's handlers under the names the route table expects (UA-449, UA-450,
 * UA-451): each under its own name, the aliased ones under the route's name, the MCP server routes
 * with their `:id` read as `serverId`. The host's empty answers (empties.ts) fill in what the store's
 * handlers don't cover: the local profile and onboarding, `empties.ok` and `empties.blocks`; where
 * both have a name, the store's wins, since it branches on the path. The coding job record routes
 * answer from the store; the generate and run routes from the orchestrator, when there is one.
 * With the engine's relay, only the handlers of what the engine leaves to the app. Returns the names registered.
 */
export function wireBuildHandlers(registry: HandlerRegistry, store: BuildStore, options: WiringOptions = {}): string[] {
  const { orchestrator, engine, ...handlerOptions } = options;
  const built = buildHandlers(store, {
    ...handlerOptions,
    ...(orchestrator && {
      startTestRun: handlerOptions.startTestRun ?? ((spec, prompt, request) => orchestrator.testRun(spec, prompt, request)),
      activeRun: handlerOptions.activeRun ?? ((conversationId) => orchestrator.activeRun(conversationId)),
    }),
  });
  const wired: Record<string, Handler> = { ...built, ...jobHandlers(store), ...(orchestrator && { ...generateHandlers(orchestrator), ...runHandlers(orchestrator) }), ...(engine && { 'engine.relay': engine }) };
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
  const registered = engine ? Object.fromEntries(Object.entries(wired).filter(([name]) => ENGINE_APP_HANDLERS.has(name))) : wired;
  registry.registerAll(registered);
  return Object.keys(registered).sort();
}

/**
 * What the Build store holds, for the route table's signed-in branching: a conversation, project,
 * agent, instruction or part is known when the request's partition has it (a bundled agent is always this Mac's). A run
 * or response message is known while the orchestrator is running it; without one, never.
 */
export function knownIdsFrom(store: BuildStore, orchestrator?: Pick<LocalOrchestrator, 'knowsRun' | 'knowsResponseMessage'>): KnownIds {
  return {
    conversation: async (id, request) => !!store.conversation(request.partition, id),
    project: async (id, request) => !!store.project(request.partition, id),
    agent: async (id, request) => id.startsWith(BUNDLED_PREFIX) || !!store.agent(request.partition, id),
    instruction: async (id, request) => !!store.instruction(request.partition, id),
    part: async (id, request) => !!store.part(request.partition, id),
    run: async (id) => orchestrator?.knowsRun(id) ?? false,
    responseMessage: async (id) => orchestrator?.knowsResponseMessage(id) ?? false,
  };
}
