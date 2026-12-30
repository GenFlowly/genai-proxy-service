import type { FacadeRequest, Feature, Route, RouteParams } from './types';

/**
 * Whether the Build store on this Mac holds an item, by id. Under a signed-in account the store
 * holds the account's Build items next to what the server holds for Chat, and the id alone says
 * which; the store's handlers answer these. Without a store, nothing is known, and only This Mac
 * and a cached account are answered locally.
 */
export interface KnownIds {
  conversation(id: string, request: FacadeRequest): Promise<boolean>;
  project(id: string, request: FacadeRequest): Promise<boolean>;
  agent(id: string, request: FacadeRequest): Promise<boolean>;
  instruction(id: string, request: FacadeRequest): Promise<boolean>;
  part(id: string, request: FacadeRequest): Promise<boolean>;
  run(id: string, request: FacadeRequest): Promise<boolean>;
  responseMessage(id: string, request: FacadeRequest): Promise<boolean>;
}

export const NOTHING_KNOWN: KnownIds = {
  conversation: async () => false,
  project: async () => false,
  agent: async () => false,
  instruction: async () => false,
  part: async () => false,
  run: async () => false,
  responseMessage: async () => false,
};

/** This Mac, or a cached account: the store is the only place that answers. */
export const hostOnly = (request: FacadeRequest): boolean => request.identity.mode !== 'signedIn';
/** This Mac alone: a cached account's cloud lists are the cloud's, out of reach offline. */
const thisMac = (request: FacadeRequest): boolean => request.identity.mode === 'local';

/** The versioning routes' `:type` for the kinds this Mac versions. */
export const VERSIONED_AGENTS = 'agents';
const VERSIONED_ITEMS: Record<string, keyof KnownIds> = { instructions: 'instruction', parts: 'part' };
/** GET /parts's scopes that are the server's: parts shared with the account, and the Library. */
const SERVER_PART_SCOPES = ['shared', 'library', 'all'];

const buildSpaceQuery = (request: FacadeRequest): boolean => request.query.get('space') === 'build';

async function bodyField(request: FacadeRequest, name: string): Promise<string | null> {
  const body = await request.json<Record<string, unknown>>();
  const value = body?.[name];
  return typeof value === 'string' && value ? value : null;
}

/** The Build space, named in the query (listings) or the body (a new project, a turn). */
const buildSpace = async (request: FacadeRequest): Promise<boolean> => buildSpaceQuery(request) || (await bodyField(request, 'space')) === 'build';

/** A kind of call the engine sidecar leaves to the app, and the route table's handlers that answer it. */
export interface LeftToApp {
  methods: readonly string[];
  pattern: string;
  when?: (request: Pick<FacadeRequest, 'query'>, params: RouteParams) => boolean;
  handlers: readonly string[];
}

const VERSIONING_HANDLERS = ['versioning.draftGet', 'versioning.draftPut', 'versioning.draftDelete', 'versioning.versions', 'versioning.version', 'versioning.restore', 'versioning.commit'];

/**
 * What the engine sidecar leaves to the app while it runs (UA-610, hosts/mac/README.md "Item
 * routes"): what reaches the network, the parts the cloud lists, memories' versions, the default
 * actions' edits, the account's usage, the blocked people, and the coding job records the runner
 * keeps here. These and the `cloud: true` lines are answered by the route table without a relay;
 * every other call goes to the sidecar, and only these lines' handlers are registered then.
 */
export const LEFT_TO_APP: readonly LeftToApp[] = [
  { methods: ['POST'], pattern: '/v1/connectors/mcp/discover', handlers: ['connectors.mcpDiscover'] },
  { methods: ['POST'], pattern: '/v1/connectors/openapi/preview', handlers: ['connectors.openapiPreview'] },
  { methods: ['GET'], pattern: '/v1/parts', when: (request) => SERVER_PART_SCOPES.includes((request.query.get('scope') ?? '').trim().toLowerCase()), handlers: [] },
  { methods: ['*'], pattern: '/v1/versioning/memories/*', handlers: VERSIONING_HANDLERS },
  { methods: ['PUT', 'DELETE'], pattern: '/v1/request-agents/:type', handlers: [] },
  { methods: ['GET'], pattern: '/v1/usage/*', handlers: ['empties.usage'] },
  { methods: ['GET'], pattern: '/v1/blocks', handlers: ['empties.blocks'] },
  { methods: ['GET'], pattern: '/v1/coding-jobs/:jobId', handlers: ['jobs.record'] },
  { methods: ['GET'], pattern: '/v1/coding-jobs/:jobId/diff', handlers: ['jobs.diff'] },
];

/** The handlers registered while the engine runs: the lines it leaves to the app, and the relay of the engine's own lines. */
export const ENGINE_APP_HANDLERS: ReadonlySet<string> = new Set(['engine.relay', ...LEFT_TO_APP.flatMap((line) => line.handlers)]);

/** The line of LEFT_TO_APP a call takes, or null when it is the sidecar's. */
export function leftToApp(request: Pick<FacadeRequest, 'method' | 'path' | 'query'>): LeftToApp | null {
  for (const line of LEFT_TO_APP) {
    if (!line.methods.includes('*') && !line.methods.includes(request.method)) continue;
    const params = matchPath(line.pattern, request.path);
    if (params && (!line.when || line.when(request, params))) return line;
  }
  return null;
}

/** Matches `pattern` against a path: `:name` takes one segment, a trailing `*` the rest. */
export function matchPath(pattern: string, pathname: string): RouteParams | null {
  const wanted = pattern.split('/');
  const given = pathname.split('/');
  const params: RouteParams = {};
  for (let i = 0; i < wanted.length; i++) {
    const part = wanted[i];
    if (part === '*') {
      if (i >= given.length) return null;
      params.rest = given.slice(i).join('/');
      return params;
    }
    if (i >= given.length) return null;
    if (part.startsWith(':')) {
      if (!given[i]) return null;
      try {
        params[part.slice(1)] = decodeURIComponent(given[i]);
      } catch {
        return null;
      }
    } else if (part !== given[i]) {
      return null;
    }
  }
  return given.length === wanted.length ? params : null;
}

/** The first line whose method, pattern and `when` fit the request, with the pattern's parts; null for a route not in the table. */
export async function matchRoute(routes: readonly Route[], request: FacadeRequest): Promise<{ route: Route; params: RouteParams } | null> {
  for (const route of routes) {
    if (route.method !== '*' && route.method !== request.method) continue;
    const params = matchPath(route.pattern, request.path);
    if (!params) continue;
    if (route.when && !(await route.when(request, params))) continue;
    return { route, params };
  }
  return null;
}

/** What a forwarded route is about, for the refusal's `feature`: by the path's first part. */
export function featureOf(path: string): Feature {
  const [, , head] = path.split('/');
  switch (head) {
    case 'attachments':
      return 'attachments';
    case 'connectors':
    case 'tools':
    case 'tool-credentials':
    case 'local-mcp-servers':
      return 'connectors';
    case 'search':
    case 'instructions':
      return head === 'search' ? 'search' : 'instructions';
    case 'instruction':
      return 'instructions';
    case 'memories':
      return 'memory';
    case 'indexing':
      return 'sync';
    case 'chat':
    case 'conversation':
    case 'conversations':
    case 'project':
    case 'projects':
    case 'generate-text':
    case 'generate-text-stream':
    case 'generations':
    case 'runs':
    case 'message':
      return 'chat';
    case 'agents':
    case 'versioning':
    case 'request-agents':
    case 'helpers':
      return 'agents';
    default:
      return 'account';
  }
}

type Line = Omit<Route, 'class'>;

const local = (method: Route['method'], pattern: string, handlerName: string, when?: Route['when']): Route =>
  ({ method, pattern, class: 'local', handlerName, ...(when && { when }) });
const forward = (method: Route['method'], pattern: string, feature?: Feature, when?: Route['when']): Route =>
  ({ method, pattern, class: 'forward', feature: feature ?? featureOf(pattern), ...(when && { when }) });
/** A forward line only the cloud answers: never relayed to the engine sidecar (Route.cloud). */
const cloud = (method: Route['method'], pattern: string, feature?: Feature): Route => ({ ...forward(method, pattern, feature), cloud: true });
const publicRoute = (method: Route['method'], pattern: string): Route => ({ method, pattern, class: 'public' });

/**
 * The route table (design rules 7 to 10): one line per route the web app calls (its
 * `config/endpoints.ts`; a test holds the two equal), in order, the first fit winning. Local routes
 * name their handler; the Build store's handlers register under these names.
 *
 * Under This Mac and a cached account the Build routes are local; signed in, a Build item the store
 * knows is local too and the rest goes to the server. The turn's side calls (facts, usage, models,
 * providers, request agents, helpers) have empty local answers under This Mac and a cached account,
 * so a turn as This Mac never shows a refusal. Attachments need the account. The desktop release feed
 * is public. Anything else is forwarded.
 */
export function buildRoutes(known: KnownIds = NOTHING_KNOWN): Route[] {
  const ownedQuery = (lookup: keyof KnownIds, name: string): Route['when'] =>
    async (request) => hostOnly(request) || (!!request.query.get(name) && await known[lookup](request.query.get(name)!, request));
  const ownedParam = (lookup: keyof KnownIds, name: string): Route['when'] =>
    async (request, params) => hostOnly(request) || await known[lookup](params[name], request);
  const ownedBody = (lookup: keyof KnownIds, name: string): Route['when'] =>
    async (request) => {
      if (hostOnly(request)) return true;
      const id = await bodyField(request, name);
      return !!id && await known[lookup](id, request);
    };
  /** A turn in Build: as This Mac, or into a Build conversation or with a local Code agent, or saying so. */
  const buildTurn: Route['when'] = async (request) =>
    hostOnly(request) || await buildSpace(request) || await ownedBody('conversation', 'conversationId')!(request, {}) || await ownedBody('agent', 'agentId')!(request, {});
  /** A spec or check of the editor's graph: as This Mac, or of a Code agent, whose steps this Mac checks itself. */
  const codeGraph: Route['when'] = async (request) =>
    hostOnly(request) || (await request.json<{ graph?: { category?: unknown } }>())?.graph?.category === 'CODE';
  /**
   * A versioned item's drafts and versions: a Code agent, an instruction or a part this Mac holds
   * is answered here; as This Mac or a cached account so is any other kind of item, whose handler
   * refuses it, since it needs the account. Signed in, the rest is the server's.
   */
  const versionedLocally: Route['when'] = async (request, params) => {
    if (hostOnly(request)) return true;
    if (params.type === VERSIONED_AGENTS) return known.agent(params.entityId, request);
    const lookup = VERSIONED_ITEMS[params.type];
    return lookup ? known[lookup](params.entityId, request) : false;
  };
  /** This partition's own parts, listed here as This Mac or cached; the shared and the Library lists are the server's. */
  const ownParts: Route['when'] = async (request) => hostOnly(request) && !SERVER_PART_SCOPES.includes((request.query.get('scope') ?? '').trim().toLowerCase());
  const line = (l: Line & { class: Route['class'] }): Route => l;
  return [
    // Who the app is: locally for This Mac and a cached account, the server for an account.
    local('POST', '/v1/onboard', 'onboard.post', hostOnly),
    cloud('POST', '/v1/onboard', 'account'),
    local('GET', '/v1/profile', 'profile.get', hostOnly),
    cloud('GET', '/v1/profile', 'account'),
    local('POST', '/v1/profile/username', 'empties.ok', hostOnly),
    local('POST', '/v1/profile/discoverability', 'empties.ok', hostOnly),
    local('POST', '/v1/profile/ai-data-consent', 'empties.ok', hostOnly),
    local('POST', '/v1/profile/onboarding-completed', 'empties.ok', hostOnly),
    cloud('POST', '/v1/profile/*', 'account'),

    // Conversations in the Build space. Chat's lists as This Mac are the engine's; in a build without
    // one (production until the engine ships, UA-623) they are empty rather than refused, and the
    // turn itself says to sign in.
    local('GET', '/v1/conversations', 'conversations.list', buildSpace),
    local('GET', '/v1/conversations', 'empties.conversations', thisMac),
    forward('GET', '/v1/conversations', 'chat'),
    local('GET', '/v1/conversations/pinned', 'conversations.pinned', buildSpace),
    local('GET', '/v1/conversations/pinned', 'empties.conversations', thisMac),
    forward('GET', '/v1/conversations/pinned', 'chat'),
    local('POST', '/v1/conversation/title', 'conversations.title', ownedBody('conversation', 'conversationId')),
    forward('POST', '/v1/conversation/title', 'chat'),
    local('POST', '/v1/conversation/pin', 'conversations.pin', ownedQuery('conversation', 'conversationId')),
    local('POST', '/v1/conversation/unpin', 'conversations.unpin', ownedQuery('conversation', 'conversationId')),
    local('POST', '/v1/conversation/read', 'conversations.read', ownedQuery('conversation', 'conversationId')),
    local('POST', '/v1/conversation/fork', 'conversations.fork', ownedQuery('conversation', 'conversationId')),
    local('POST', '/v1/conversation/assign-project', 'conversations.assignProject', ownedQuery('conversation', 'conversationId')),
    local('POST', '/v1/conversation/unassign-project', 'conversations.unassignProject', ownedQuery('conversation', 'conversationId')),
    // The sidecar's (UA-619); in a build without one, a turn's facts are none, so the turn shows no refusal.
    local('GET', '/v1/conversation/learned-facts', 'empties.learnedFacts', ownedQuery('conversation', 'conversationId')),
    // Signed in, a conversation the cloud holds learns there (UA-619).
    cloud('GET', '/v1/conversation/learned-facts', 'chat'),
    cloud('*', '/v1/conversation/share', 'sharing'),
    cloud('GET', '/v1/conversation/shared', 'sharing'),
    local('GET', '/v1/conversation/:conversationId/messages/:messageId/activity-detail', 'conversations.activityDetail', ownedParam('conversation', 'conversationId')),
    local('GET', '/v1/chat', 'conversations.get', ownedQuery('conversation', 'conversationId')),
    forward('GET', '/v1/chat', 'chat'),
    local('DELETE', '/v1/conversation/:conversationId', 'conversations.delete', ownedParam('conversation', 'conversationId')),
    forward('*', '/v1/conversation/*', 'chat'),

    // Projects in the Build space.
    local('GET', '/v1/projects', 'projects.list', buildSpace),
    local('GET', '/v1/projects', 'empties.projects', thisMac),
    forward('GET', '/v1/projects', 'chat'),
    local('GET', '/v1/projects/conversations', 'projects.conversations', buildSpace),
    local('GET', '/v1/projects/conversations', 'empties.conversations', thisMac),
    forward('GET', '/v1/projects/conversations', 'chat'),
    local('POST', '/v1/project', 'projects.create', async (request) => hostOnly(request) || await buildSpace(request)),
    forward('POST', '/v1/project', 'chat'),
    local('POST', '/v1/project/rename', 'projects.rename', ownedQuery('project', 'projectId')),
    forward('POST', '/v1/project/rename', 'chat'),
    local('DELETE', '/v1/project', 'projects.delete', ownedQuery('project', 'projectId')),
    forward('DELETE', '/v1/project', 'chat'),

    // The turn: the generation stream and what the page calls around it.
    local('POST', '/v1/generate-text-stream', 'generate.stream', buildTurn),
    forward('POST', '/v1/generate-text-stream', 'chat'),
    local('POST', '/v1/generate-text', 'generate.text', buildTurn),
    forward('POST', '/v1/generate-text', 'chat'),
    local('POST', '/v1/generations/cancel', 'generate.cancel', ownedQuery('responseMessage', 'responseMessageId')),
    forward('POST', '/v1/generations/cancel', 'chat'),
    local('GET', '/v1/runs/:runId/stream', 'runs.reattach', ownedParam('run', 'runId')),
    local('POST', '/v1/runs/:runId/resume', 'runs.resume', ownedParam('run', 'runId')),
    forward('*', '/v1/runs/*', 'chat'),
    local('GET', '/v1/message/usage', 'empties.aiUsage', ownedQuery('conversation', 'conversationId')),
    forward('GET', '/v1/message/usage', 'chat'),
    local('GET', '/v1/models', 'empties.models', hostOnly),
    forward('GET', '/v1/models', 'chat'),
    local('GET', '/v1/providers', 'empties.providers', hostOnly),
    forward('GET', '/v1/providers', 'chat'),
    local('GET', '/v1/request-agents', 'empties.requestAgents', hostOnly),
    forward('*', '/v1/request-agents', 'agents'),
    forward('*', '/v1/request-agents/*', 'agents'),
    local('GET', '/v1/helpers', 'empties.helpers', hostOnly),
    forward('*', '/v1/helpers', 'agents'),
    forward('*', '/v1/helpers/*', 'agents'),
    local('GET', '/v1/usage/*', 'empties.usage', hostOnly),
    forward('GET', '/v1/usage/*', 'account'),
    local('GET', '/v1/blocks', 'empties.blocks', hostOnly),
    cloud('*', '/v1/blocks', 'sharing'),
    cloud('*', '/v1/blocks/*', 'sharing'),
    cloud('*', '/v1/reports', 'sharing'),
    cloud('GET', '/v1/shared-item/owner', 'sharing'),

    // What this Mac runs: coding preferences, local MCP servers, coding job records.
    local('GET', '/v1/coding-preferences', 'preferences.list'),
    local('PUT', '/v1/coding-preferences/:scope/:id', 'preferences.set'),
    local('DELETE', '/v1/coding-preferences/:scope/:id', 'preferences.delete'),
    local('GET', '/v1/local-mcp-servers', 'mcp.list'),
    local('POST', '/v1/local-mcp-servers', 'mcp.create'),
    local('PUT', '/v1/local-mcp-servers/:id', 'mcp.update'),
    local('DELETE', '/v1/local-mcp-servers/:id', 'mcp.delete'),
    local('PUT', '/v1/local-mcp-servers/:id/tools', 'mcp.tools'),
    local('GET', '/v1/coding-jobs/:jobId', 'jobs.record'),
    local('GET', '/v1/coding-jobs/:jobId/diff', 'jobs.diff'),

    // Agents: the Code agents on this Mac, and their versions.
    local('GET', '/v1/agents', 'agents.list', hostOnly),
    forward('GET', '/v1/agents', 'agents'),
    local('POST', '/v1/agents/graph', 'agents.create', async (request) => hostOnly(request) || (await bodyField(request, 'category')) === 'CODE'),
    forward('POST', '/v1/agents/graph', 'agents'),
    local('POST', '/v1/agents/spec', 'agents.spec', codeGraph),
    forward('POST', '/v1/agents/spec', 'agents'),
    local('POST', '/v1/agents/check', 'agents.check', codeGraph),
    forward('POST', '/v1/agents/check', 'agents'),
    local('POST', '/v1/agents/validate', 'agents.specValidate', hostOnly),
    forward('POST', '/v1/agents/validate', 'agents'),
    local('POST', '/v1/agents/import', 'agents.import', hostOnly),
    forward('POST', '/v1/agents/import', 'agents'),
    local('GET', '/v1/agents/:graphId/validation', 'agents.validation', ownedParam('agent', 'graphId')),
    local('POST', '/v1/agents/:graphId/fork', 'agents.fork', ownedParam('agent', 'graphId')),
    local('GET', '/v1/agents/:graphId/export', 'agents.export', ownedParam('agent', 'graphId')),
    local('POST', '/v1/agents/:graphId/test-runs', 'agents.testRun', ownedParam('agent', 'graphId')),
    forward('*', '/v1/agents/:graphId/test-runs', 'agents'),
    forward('*', '/v1/agents/:graphId/test-runs/*', 'agents'),
    local('GET', '/v1/agents/:graphId', 'agents.get', ownedParam('agent', 'graphId')),
    local('PUT', '/v1/agents/:graphId', 'agents.update', ownedParam('agent', 'graphId')),
    local('DELETE', '/v1/agents/:graphId', 'agents.delete', ownedParam('agent', 'graphId')),
    forward('*', '/v1/agents/*', 'agents'),
    local('GET', '/v1/versioning/:type/:entityId/draft', 'versioning.draftGet', versionedLocally),
    local('PUT', '/v1/versioning/:type/:entityId/draft', 'versioning.draftPut', versionedLocally),
    local('DELETE', '/v1/versioning/:type/:entityId/draft', 'versioning.draftDelete', versionedLocally),
    local('GET', '/v1/versioning/:type/:entityId/versions', 'versioning.versions', versionedLocally),
    local('GET', '/v1/versioning/:type/:entityId/versions/:version', 'versioning.version', versionedLocally),
    local('POST', '/v1/versioning/:type/:entityId/restore', 'versioning.restore', versionedLocally),
    local('POST', '/v1/versioning/:type/:entityId/commit', 'versioning.commit', versionedLocally),
    forward('*', '/v1/versioning', 'agents'),
    forward('*', '/v1/versioning/*', 'agents'),

    // Search: the engine sidecar's, as This Mac and cached, and for the Build space (UA-620).
    local('GET', '/v1/search', 'engine.relay', async (request) => hostOnly(request) || buildSpaceQuery(request)),
    cloud('GET', '/v1/search', 'search'),

    // Attachments need the account: refused as This Mac, offline when cached.
    forward('POST', '/v1/attachments', 'attachments'),
    forward('GET', '/v1/attachments/url', 'attachments'),

    // The desktop release feed and the download, for anyone.
    publicRoute('GET', '/v1/desktop/releases'),
    publicRoute('GET', '/v1/desktop/releases/download'),

    // The account's own: keys and configs, instructions, memories, connectors and tools, people, the account itself.
    // A key the page saves is sealed on this Mac before it goes to the cloud (UA-635); as This Mac and cached the forward answers.
    local('POST', '/v1/store-api-key', 'credentials.vendorKey'),
    forward('*', '/v1/store-api-key', 'account'),
    forward('*', '/v1/store-vendor-config', 'account'),
    local('POST', '/v1/store-embedding-key', 'credentials.embeddingKey'),
    forward('*', '/v1/store-embedding-key', 'account'),
    local('POST', '/v1/store-vector-db-config', 'credentials.vectorDb'),
    forward('*', '/v1/store-vector-db-config', 'account'),
    // The page's preference saves (its agent pick, its defaults) are taken as This Mac and offline: the page keeps them itself and shows no failure.
    local('POST', '/v1/save-ai-config', 'empties.ok', hostOnly),
    forward('*', '/v1/save-ai-config', 'account'),
    forward('*', '/v1/embedding-keys', 'account'),
    forward('*', '/v1/embedding-keys/:vendor', 'account'),
    cloud('GET', '/v1/embedding-models', 'account'),
    // Older items are embedded again in the cloud's index alone; this Mac's makes its own vectors after a change of model.
    cloud('GET', '/v1/embedding-models/older-items', 'account'),
    cloud('POST', '/v1/embedding-models/older-items/embed-again', 'account'),
    // Instructions and parts (UA-545): as This Mac and cached, here; signed in, the ones the store holds; sharing, search and the Library are the server's.
    local('POST', '/v1/instruction/draft', 'instructions.draft', hostOnly),
    local('POST', '/v1/instruction', 'instructions.create', ownedBody('instruction', 'existingInstructionId')),
    local('GET', '/v1/instruction/version', 'instructions.version', ownedQuery('instruction', 'instructionId')),
    local('GET', '/v1/instruction/:instructionId/usage', 'instructions.usage', hostOnly),
    cloud('*', '/v1/instruction/share', 'instructions'),
    cloud('GET', '/v1/instruction/shared', 'instructions'),
    local('DELETE', '/v1/instruction/:instructionId', 'instructions.delete', ownedParam('instruction', 'instructionId')),
    forward('*', '/v1/instruction', 'instructions'),
    forward('*', '/v1/instruction/*', 'instructions'),
    local('GET', '/v1/instructions', 'instructions.list', hostOnly),
    local('GET', '/v1/instructions/templates', 'instructions.templates', hostOnly),
    local('GET', '/v1/instructions/recent', 'instructions.recent', hostOnly),
    local('GET', '/v1/instructions/search', 'engine.relay', hostOnly),
    cloud('GET', '/v1/instructions/search', 'instructions'),
    forward('*', '/v1/instructions', 'instructions'),
    forward('*', '/v1/instructions/*', 'instructions'),
    local('POST', '/v1/part/draft', 'parts.draft', hostOnly),
    local('POST', '/v1/part', 'parts.create', hostOnly),
    forward('*', '/v1/part', 'instructions'),
    forward('*', '/v1/part/*', 'instructions'),
    local('GET', '/v1/parts', 'parts.list', ownParts),
    forward('*', '/v1/parts', 'instructions'),
    local('GET', '/v1/parts/search', 'engine.relay', hostOnly),
    cloud('*', '/v1/parts/search', 'instructions'),
    cloud('*', '/v1/parts/share', 'instructions'),
    cloud('GET', '/v1/parts/shared', 'instructions'),
    local('GET', '/v1/parts/:partId/version', 'parts.version', ownedParam('part', 'partId')),
    local('GET', '/v1/parts/:partId/followers', 'parts.followers', ownedParam('part', 'partId')),
    local('GET', '/v1/parts/:partId', 'parts.get', ownedParam('part', 'partId')),
    local('DELETE', '/v1/parts/:partId', 'parts.delete', ownedParam('part', 'partId')),
    forward('*', '/v1/parts/*', 'instructions'),
    // Memory (UA-619): the engine sidecar's as This Mac and cached; signed in, the cloud's until memories sync.
    local('*', '/v1/memories', 'engine.relay', hostOnly),
    cloud('*', '/v1/memories', 'memory'),
    local('*', '/v1/memories/*', 'engine.relay', hostOnly),
    cloud('*', '/v1/memories/*', 'memory'),
    // Connectors (P-UA-41): as This Mac and cached, the store's and the vault's; signed in, the cloud's list with this Mac's laid over
    // it, a removal of what this Mac holds, and a key kept here too and sealed before it goes. As This Mac and cached the tool list is the
    // OpenAPI connectors' operations, read-only; hand-written tools are the cloud's.
    local('GET', '/v1/connectors', 'connectors.list'),
    local('DELETE', '/v1/connectors/:id', 'connectors.delete'),
    local('POST', '/v1/connectors/mcp/discover', 'connectors.mcpDiscover', hostOnly),
    local('POST', '/v1/connectors/mcp/connect', 'connectors.mcpConnect', hostOnly),
    local('POST', '/v1/connectors/openapi/preview', 'connectors.openapiPreview', hostOnly),
    local('POST', '/v1/connectors/openapi/import', 'connectors.openapiImport', hostOnly),
    forward('*', '/v1/connectors', 'connectors'),
    forward('*', '/v1/connectors/*', 'connectors'),
    local('GET', '/v1/tools', 'connectors.tools', hostOnly),
    // Hand-written tools are the cloud's.
    cloud('POST', '/v1/tools', 'connectors'),
    forward('*', '/v1/tools', 'connectors'),
    cloud('*', '/v1/tools/*', 'connectors'),
    local('GET', '/v1/tool-credentials/sealing-key', 'credentials.sealingKey'),
    local('GET', '/v1/tool-credentials', 'credentials.list', hostOnly),
    local('POST', '/v1/tool-credentials', 'credentials.store'),
    local('DELETE', '/v1/tool-credentials/:toolType', 'credentials.delete'),
    forward('*', '/v1/tool-credentials', 'connectors'),
    forward('*', '/v1/tool-credentials/*', 'connectors'),
    cloud('*', '/v1/developer/api-keys', 'account'),
    cloud('*', '/v1/developer/api-keys/:keyId', 'account'),
    // The account's Macs (UA-633): the cloud's registry, read and revoked from Settings › Account.
    cloud('*', '/v1/devices', 'account'),
    cloud('*', '/v1/devices/*', 'account'),
    cloud('GET', '/v1/users/search', 'sharing'),
    cloud('DELETE', '/v1/indexing/chats', 'sync'),
    cloud('DELETE', '/v1/credentials', 'account'),
    cloud('DELETE', '/v1/account', 'account'),

    // A route this table doesn't know is the server's.
    line({ method: '*', pattern: '/v1/*', class: 'forward' }),
  ];
}
