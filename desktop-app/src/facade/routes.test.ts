import fs from 'fs';
import path from 'path';
import { buildRoutes, featureOf, hostOnly, KnownIds, matchPath, matchRoute, NOTHING_KNOWN } from './routes';
import { toFacadeRequest } from './facade';
import type { HostIdentity, Route } from './types';

const ENDPOINTS = path.join(__dirname, '..', '..', '..', 'genai-react-app', 'src', 'config', 'endpoints.ts');

const LOCAL: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } };
const SIGNED_IN: HostIdentity = { mode: 'signedIn', user: { id: 'cus_1', name: 'Neel' } };

function request(method: string, pathAndQuery: string, identity: HostIdentity = LOCAL, body?: unknown) {
  return toFacadeRequest(new Request(`unbiase-app://app/api${pathAndQuery}`, { method, ...(body !== undefined && { body: JSON.stringify(body), headers: { 'content-type': 'application/json' } }) }), identity);
}

/**
 * Every path the web app calls, from its endpoints.ts: each template below `/api/v1`, its
 * interpolations as `:p` and its query string dropped.
 */
function webPaths(): string[] {
  const source = fs.readFileSync(ENDPOINTS, 'utf8');
  const paths = new Set<string>();
  for (const match of source.matchAll(/\$\{BASE\}\$\{API_PREFIX\}([^`]*)`/g)) {
    const template = match[1].replace(/\$\{[^}]*\}/g, ':p').split('?')[0];
    paths.add(`/v1${template}`);
  }
  return [...paths].sort();
}

describe('matchPath', () => {
  it('takes literal parts, named parts and a trailing rest', () => {
    expect(matchPath('/v1/conversations', '/v1/conversations')).toEqual({});
    expect(matchPath('/v1/conversations', '/v1/conversations/pinned')).toBeNull();
    expect(matchPath('/v1/conversation/:conversationId', '/v1/conversation/c%201')).toEqual({ conversationId: 'c 1' });
    expect(matchPath('/v1/conversation/:conversationId', '/v1/conversation/')).toBeNull();
    expect(matchPath('/v1/conversation/:conversationId', '/v1/conversation/c/messages')).toBeNull();
    expect(matchPath('/v1/versioning/agents/:id/*', '/v1/versioning/agents/g1/versions/3')).toEqual({ id: 'g1', rest: 'versions/3' });
    expect(matchPath('/v1/*', '/v1')).toBeNull();
    expect(matchPath('/v1/*', '/v1/anything/at/all')).toEqual({ rest: 'anything/at/all' });
    expect(matchPath('/v1/conversation/:conversationId', '/v1/conversation/%E0%A4%A')).toBeNull();
  });
});

describe('the route table', () => {
  const routes = buildRoutes();

  it('has a line for every path the web app calls', () => {
    const paths = webPaths();
    expect(paths.length).toBeGreaterThan(80);
    const unmatched = paths.filter((p) => !routes.some((route) => route.pattern !== '/v1/*' && matchPath(route.pattern, p)));
    expect(unmatched).toEqual([]);
  });

  it('names a handler on every local line and a feature on every forward line, and ends with the catch-all', () => {
    for (const route of routes) {
      if (route.class === 'local') expect(route.handlerName).toMatch(/^[a-z]+\.[a-zA-Z]+$/);
      if (route.class === 'forward' && route.pattern !== '/v1/*') expect(route.feature).toBeTruthy();
    }
    expect(routes[routes.length - 1]).toEqual({ method: '*', pattern: '/v1/*', class: 'forward' });
    expect(routes.filter((r) => r.class === 'public').map((r) => r.pattern)).toEqual(['/v1/desktop/releases', '/v1/desktop/releases/download']);
  });

  const classOf = async (method: string, pathAndQuery: string, identity: HostIdentity, body?: unknown, table: readonly Route[] = routes) => {
    const matched = await matchRoute(table, request(method, pathAndQuery, identity, body));
    return matched ? `${matched.route.class}${matched.route.handlerName ? `:${matched.route.handlerName}` : ''}${matched.route.feature ? `:${matched.route.feature}` : ''}` : 'none';
  };

  it.each([
    ['GET', '/v1/conversations?space=build&pageSize=10', 'local:conversations.list', 'local:conversations.list'],
    ['GET', '/v1/conversations/pinned?space=build', 'local:conversations.pinned', 'local:conversations.pinned'],
    ['GET', '/v1/projects?space=build', 'local:projects.list', 'local:projects.list'],
    ['POST', '/v1/conversation/pin?conversationId=c1', 'local:conversations.pin', 'forward:chat'],
    ['POST', '/v1/conversation/read?conversationId=c1', 'local:conversations.read', 'forward:chat'],
    ['POST', '/v1/conversation/fork?conversationId=c1&messageId=m', 'local:conversations.fork', 'forward:chat'],
    ['GET', '/v1/chat?conversationId=c1', 'local:conversations.get', 'forward:chat'],
    ['DELETE', '/v1/conversation/c1', 'local:conversations.delete', 'forward:chat'],
    ['GET', '/v1/conversation/c1/messages/m1/activity-detail', 'local:conversations.activityDetail', 'forward:chat'],
    ['GET', '/v1/conversation/learned-facts?conversationId=c1&messageId=m1', 'local:empties.learnedFacts', 'forward:chat'],
    ['POST', '/v1/conversation/share', 'forward:sharing', 'forward:sharing'],
    ['GET', '/v1/conversation/shared?conversationId=c1', 'forward:sharing', 'forward:sharing'],
    ['POST', '/v1/project/rename?projectId=p1', 'local:projects.rename', 'forward:chat'],
    ['DELETE', '/v1/project?projectId=p1', 'local:projects.delete', 'forward:chat'],
    ['POST', '/v1/generate-text-stream', 'local:generate.stream', 'forward:chat'],
    ['POST', '/v1/generations/cancel?responseMessageId=r1', 'local:generate.cancel', 'forward:chat'],
    ['GET', '/v1/runs/r1/stream?conversationId=c1&fromSeq=0', 'local:runs.reattach', 'forward:chat'],
    ['POST', '/v1/runs/r1/resume?conversationId=c1', 'local:runs.resume', 'forward:chat'],
    ['GET', '/v1/message/usage?conversationId=c1&messageId=m1', 'local:empties.aiUsage', 'forward:chat'],
    ['GET', '/v1/models?vendors=openai', 'local:empties.models', 'forward:chat'],
    ['GET', '/v1/providers', 'local:empties.providers', 'forward:chat'],
    ['GET', '/v1/request-agents', 'local:empties.requestAgents', 'forward:agents'],
    ['PUT', '/v1/request-agents/CONVERSATION', 'forward:agents', 'forward:agents'],
    ['GET', '/v1/helpers', 'local:empties.helpers', 'forward:agents'],
    ['DELETE', '/v1/helpers/h1', 'forward:agents', 'forward:agents'],
    ['GET', '/v1/usage/llm?from=a&to=b', 'local:empties.usage', 'forward:account'],
    ['GET', '/v1/blocks', 'local:empties.blocks', 'forward:sharing'],
    ['POST', '/v1/reports', 'forward:sharing', 'forward:sharing'],
    ['POST', '/v1/onboard', 'local:onboard.post', 'forward:account'],
    ['GET', '/v1/profile', 'local:profile.get', 'forward:account'],
    ['POST', '/v1/profile/onboarding-completed', 'local:empties.ok', 'forward:account'],
    ['POST', '/v1/profile/ai-data-consent', 'local:empties.ok', 'forward:account'],
    ['POST', '/v1/save-ai-config', 'local:empties.ok', 'forward:account'],
    ['GET', '/v1/coding-preferences', 'local:preferences.list', 'local:preferences.list'],
    ['PUT', '/v1/coding-preferences/chat/c1', 'local:preferences.set', 'local:preferences.set'],
    ['DELETE', '/v1/coding-preferences/project/p1', 'local:preferences.delete', 'local:preferences.delete'],
    ['GET', '/v1/local-mcp-servers', 'local:mcp.list', 'local:mcp.list'],
    ['POST', '/v1/local-mcp-servers', 'local:mcp.create', 'local:mcp.create'],
    ['PUT', '/v1/local-mcp-servers/lms_1', 'local:mcp.update', 'local:mcp.update'],
    ['PUT', '/v1/local-mcp-servers/lms_1/tools', 'local:mcp.tools', 'local:mcp.tools'],
    ['GET', '/v1/coding-jobs/j1', 'local:jobs.record', 'local:jobs.record'],
    ['GET', '/v1/coding-jobs/j1/diff', 'local:jobs.diff', 'local:jobs.diff'],
    ['GET', '/v1/agents', 'local:agents.list', 'forward:agents'],
    ['GET', '/v1/agents/g1', 'local:agents.get', 'forward:agents'],
    ['PUT', '/v1/agents/g1', 'local:agents.update', 'forward:agents'],
    ['DELETE', '/v1/agents/g1', 'local:agents.delete', 'forward:agents'],
    ['GET', '/v1/agents/g1/validation', 'local:agents.validation', 'forward:agents'],
    ['POST', '/v1/agents/g1/fork', 'local:agents.fork', 'forward:agents'],
    ['GET', '/v1/agents/g1/export?format=yaml', 'local:agents.export', 'forward:agents'],
    ['GET', '/v1/agents/g1/test-runs', 'forward:agents', 'forward:agents'],
    ['DELETE', '/v1/agents/g1/test-runs/r1', 'forward:agents', 'forward:agents'],
    ['POST', '/v1/agents/g1/test-runs', 'local:agents.testRun', 'forward:agents'],
    ['POST', '/v1/agents/spec', 'local:agents.spec', 'forward:agents'],
    ['POST', '/v1/agents/check', 'local:agents.check', 'forward:agents'],
    ['POST', '/v1/agents/validate', 'local:agents.specValidate', 'forward:agents'],
    ['POST', '/v1/agents/import', 'local:agents.import', 'forward:agents'],
    ['GET', '/v1/versioning/agents/g1/draft', 'local:versioning.draftGet', 'forward:agents'],
    ['PUT', '/v1/versioning/agents/g1/draft', 'local:versioning.draftPut', 'forward:agents'],
    ['DELETE', '/v1/versioning/agents/g1/draft?rev=1', 'local:versioning.draftDelete', 'forward:agents'],
    ['GET', '/v1/versioning/agents/g1/versions?limit=50', 'local:versioning.versions', 'forward:agents'],
    ['GET', '/v1/versioning/agents/g1/versions/3', 'local:versioning.version', 'forward:agents'],
    ['POST', '/v1/versioning/agents/g1/restore', 'local:versioning.restore', 'forward:agents'],
    ['POST', '/v1/versioning/agents/g1/commit', 'local:versioning.commit', 'forward:agents'],
    ['GET', '/v1/versioning/instructions/i1/draft', 'local:versioning.draftGet', 'forward:agents'],
    ['GET', '/v1/versioning/agents/g1/elsewhere', 'forward:agents', 'forward:agents'],
    ['GET', '/v1/search?q=x&types=conversation&space=build', 'local:engine.relay', 'local:engine.relay'],
    ['GET', '/v1/search?q=x&types=conversation', 'local:engine.relay', 'forward:search'],
    ['POST', '/v1/attachments', 'forward:attachments', 'forward:attachments'],
    ['GET', '/v1/attachments/url?attachmentId=a', 'forward:attachments', 'forward:attachments'],
    ['GET', '/v1/desktop/releases', 'public', 'public'],
    ['GET', '/v1/desktop/releases/download', 'public', 'public'],
    ['GET', '/v1/instructions', 'local:instructions.list', 'forward:instructions'],
    ['GET', '/v1/instructions?all=true', 'local:instructions.list', 'forward:instructions'],
    ['GET', '/v1/instructions/templates', 'local:instructions.templates', 'forward:instructions'],
    ['GET', '/v1/instructions/recent?limit=3', 'local:instructions.recent', 'forward:instructions'],
    ['GET', '/v1/instructions/search?q=x', 'local:engine.relay', 'forward:instructions'],
    ['POST', '/v1/instruction', 'local:instructions.create', 'forward:instructions'],
    ['POST', '/v1/instruction/draft', 'local:instructions.draft', 'forward:instructions'],
    ['GET', '/v1/instruction/version?instructionId=i1&version=2', 'local:instructions.version', 'forward:instructions'],
    ['DELETE', '/v1/instruction/i1', 'local:instructions.delete', 'forward:instructions'],
    ['GET', '/v1/instruction/i1/usage', 'local:instructions.usage', 'forward:instructions'],
    ['POST', '/v1/instruction/share', 'forward:instructions', 'forward:instructions'],
    ['DELETE', '/v1/instruction/share?instructionId=i1&targetCustomerId=c', 'forward:instructions', 'forward:instructions'],
    ['GET', '/v1/instruction/shared?instructionId=i1', 'forward:instructions', 'forward:instructions'],
    ['POST', '/v1/part', 'local:parts.create', 'forward:instructions'],
    ['POST', '/v1/part/draft', 'local:parts.draft', 'forward:instructions'],
    ['GET', '/v1/parts', 'local:parts.list', 'forward:instructions'],
    ['GET', '/v1/parts?scope=mine&limit=50', 'local:parts.list', 'forward:instructions'],
    ['GET', '/v1/parts?scope=library', 'forward:instructions', 'forward:instructions'],
    ['GET', '/v1/parts?scope=shared', 'forward:instructions', 'forward:instructions'],
    ['GET', '/v1/parts?scope=all', 'forward:instructions', 'forward:instructions'],
    ['GET', '/v1/parts?scope=nonsense', 'local:parts.list', 'forward:instructions'],
    ['GET', '/v1/parts/search?q=x&scope=library', 'local:engine.relay', 'forward:instructions'],
    ['POST', '/v1/parts/share', 'forward:instructions', 'forward:instructions'],
    ['DELETE', '/v1/parts/share?partId=p1&targetCustomerId=c', 'forward:instructions', 'forward:instructions'],
    ['GET', '/v1/parts/shared?partId=p1', 'forward:instructions', 'forward:instructions'],
    ['GET', '/v1/parts/p1', 'local:parts.get', 'forward:instructions'],
    ['GET', '/v1/parts/p1/version?version=2', 'local:parts.version', 'forward:instructions'],
    ['GET', '/v1/parts/p1/followers', 'local:parts.followers', 'forward:instructions'],
    ['DELETE', '/v1/parts/p1?freezeOwn=true', 'local:parts.delete', 'forward:instructions'],
    ['GET', '/v1/versioning/parts/p1/draft', 'local:versioning.draftGet', 'forward:agents'],
    ['POST', '/v1/versioning/instructions/i1/commit', 'local:versioning.commit', 'forward:agents'],
    ['POST', '/v1/store-api-key', 'local:credentials.vendorKey', 'local:credentials.vendorKey'],
    ['POST', '/v1/store-embedding-key', 'local:credentials.embeddingKey', 'local:credentials.embeddingKey'],
    ['POST', '/v1/store-vector-db-config', 'local:credentials.vectorDb', 'local:credentials.vectorDb'],
    ['POST', '/v1/store-vendor-config', 'forward:account', 'forward:account'],
    ['GET', '/v1/embedding-keys', 'forward:account', 'forward:account'],
    ['GET', '/v1/memories', 'local:engine.relay', 'forward:memory'],
    ['POST', '/v1/memories/MEM%231/move', 'local:engine.relay', 'forward:memory'],
    ['GET', '/v1/connectors', 'local:connectors.list', 'local:connectors.list'],
    ['DELETE', '/v1/connectors/deepwiki', 'local:connectors.delete', 'local:connectors.delete'],
    ['POST', '/v1/connectors/mcp/discover', 'local:connectors.mcpDiscover', 'forward:connectors'],
    ['POST', '/v1/connectors/mcp/connect', 'local:connectors.mcpConnect', 'forward:connectors'],
    ['POST', '/v1/connectors/openapi/preview', 'local:connectors.openapiPreview', 'forward:connectors'],
    ['POST', '/v1/connectors/openapi/import', 'local:connectors.openapiImport', 'forward:connectors'],
    ['GET', '/v1/tool-credentials/sealing-key', 'local:credentials.sealingKey', 'local:credentials.sealingKey'],
    ['GET', '/v1/tool-credentials', 'local:credentials.list', 'forward:connectors'],
    ['POST', '/v1/tool-credentials', 'local:credentials.store', 'local:credentials.store'],
    ['DELETE', '/v1/tool-credentials/LINEAR', 'local:credentials.delete', 'local:credentials.delete'],
    ['GET', '/v1/tools', 'local:connectors.tools', 'forward:connectors'],
    ['GET', '/v1/tools/t1', 'forward:connectors', 'forward:connectors'],
    ['PUT', '/v1/tools/t1', 'forward:connectors', 'forward:connectors'],
    ['POST', '/v1/tools/t1/dry-run', 'forward:connectors', 'forward:connectors'],
    ['DELETE', '/v1/developer/api-keys/k1', 'forward:account', 'forward:account'],
    ['DELETE', '/v1/account', 'forward:account', 'forward:account'],
    ['DELETE', '/v1/indexing/chats', 'forward:sync', 'forward:sync'],
    ['GET', '/v1/users/search?username=x', 'forward:sharing', 'forward:sharing'],
    ['GET', '/v1/something/new', 'forward', 'forward'],
  ])('%s %s: %s as This Mac, %s signed in with nothing known locally', async (method, pathAndQuery, asLocal, asSignedIn) => {
    expect(await classOf(method, pathAndQuery, LOCAL)).toBe(asLocal);
    expect(await classOf(method, pathAndQuery, { mode: 'cached', user: SIGNED_IN.user })).toBe(asLocal);
    expect(await classOf(method, pathAndQuery, SIGNED_IN)).toBe(asSignedIn);
  });

  it.each([
    ['/v1/conversations?space=chat', 'empties.conversations'],
    ['/v1/conversations', 'empties.conversations'],
    ['/v1/conversations/pinned?space=chat', 'empties.conversations'],
    ['/v1/projects?space=chat', 'empties.projects'],
    ['/v1/projects/conversations?space=chat&projectId=p', 'empties.conversations'],
  ])("Chat's lists GET %s are empty as This Mac in a build without the engine, and the cloud's for an account, cached or signed in (UA-623)", async (pathAndQuery, handler) => {
    expect(await classOf('GET', pathAndQuery, LOCAL)).toBe(`local:${handler}`);
    expect(await classOf('GET', pathAndQuery, { mode: 'cached', user: SIGNED_IN.user })).toBe('forward:chat');
    expect(await classOf('GET', pathAndQuery, SIGNED_IN)).toBe('forward:chat');
  });

  it('reads the Build space from the body for a new project and a turn', async () => {
    expect(await classOf('POST', '/v1/project', SIGNED_IN, { name: 'Site', space: 'build' })).toBe('local:projects.create');
    expect(await classOf('POST', '/v1/project', SIGNED_IN, { name: 'Site', space: 'chat' })).toBe('forward:chat');
    expect(await classOf('POST', '/v1/project', SIGNED_IN, { name: 'Site' })).toBe('forward:chat');
    expect(await classOf('POST', '/v1/project', LOCAL, { name: 'Site' })).toBe('local:projects.create');
    expect(await classOf('POST', '/v1/generate-text-stream', SIGNED_IN, { conversationId: '', space: 'build' })).toBe('local:generate.stream');
    expect(await classOf('POST', '/v1/generate-text-stream', SIGNED_IN, { conversationId: 'c-server' })).toBe('forward:chat');
    expect(await classOf('POST', '/v1/agents/graph', SIGNED_IN, { category: 'CODE' })).toBe('local:agents.create');
    expect(await classOf('POST', '/v1/agents/graph', SIGNED_IN, { category: 'CONVERSATION' })).toBe('forward:agents');
    expect(await classOf('POST', '/v1/agents/check', SIGNED_IN, { graph: { category: 'CODE' } })).toBe('local:agents.check');
    expect(await classOf('POST', '/v1/agents/check', SIGNED_IN, { graph: { category: 'CONVERSATION' } })).toBe('forward:agents');
    expect(await classOf('POST', '/v1/agents/spec', SIGNED_IN, { graph: { category: 'CODE' }, format: 'yaml' })).toBe('local:agents.spec');
    expect(await classOf('POST', '/v1/agents/spec', SIGNED_IN, { graph: {}, format: 'yaml' })).toBe('forward:agents');
    expect(await classOf('POST', '/v1/agents/spec', LOCAL, { graph: {}, format: 'yaml' })).toBe('local:agents.spec');
  });

  it('signed in, an item the Build store knows is local, by id', async () => {
    const known: KnownIds = {
      ...NOTHING_KNOWN,
      conversation: async (id) => id === 'c-local',
      project: async (id) => id === 'p-local',
      agent: async (id) => id === 'g-local',
      instruction: async (id) => id === 'i-local',
      part: async (id) => id === 'p-local',
      run: async (id) => id === 'r-local',
      responseMessage: async (id) => id === 'm-local',
    };
    const table = buildRoutes(known);
    expect(await classOf('GET', '/v1/chat?conversationId=c-local', SIGNED_IN, undefined, table)).toBe('local:conversations.get');
    expect(await classOf('GET', '/v1/chat?conversationId=c-server', SIGNED_IN, undefined, table)).toBe('forward:chat');
    expect(await classOf('POST', '/v1/conversation/pin?conversationId=c-local', SIGNED_IN, undefined, table)).toBe('local:conversations.pin');
    expect(await classOf('POST', '/v1/conversation/title', SIGNED_IN, { conversationId: 'c-local' }, table)).toBe('local:conversations.title');
    expect(await classOf('POST', '/v1/conversation/title', SIGNED_IN, { conversationId: 'c-server' }, table)).toBe('forward:chat');
    expect(await classOf('POST', '/v1/project/rename?projectId=p-local', SIGNED_IN, undefined, table)).toBe('local:projects.rename');
    expect(await classOf('POST', '/v1/generate-text-stream', SIGNED_IN, { conversationId: 'c-local' }, table)).toBe('local:generate.stream');
    expect(await classOf('POST', '/v1/generate-text-stream', SIGNED_IN, { conversationId: '', agentId: 'g-local' }, table)).toBe('local:generate.stream');
    expect(await classOf('POST', '/v1/generations/cancel?responseMessageId=m-local', SIGNED_IN, undefined, table)).toBe('local:generate.cancel');
    expect(await classOf('GET', '/v1/runs/r-local/stream?conversationId=c', SIGNED_IN, undefined, table)).toBe('local:runs.reattach');
    expect(await classOf('GET', '/v1/agents/g-local', SIGNED_IN, undefined, table)).toBe('local:agents.get');
    expect(await classOf('GET', '/v1/versioning/agents/g-local/draft', SIGNED_IN, undefined, table)).toBe('local:versioning.draftGet');
    expect(await classOf('GET', '/v1/versioning/agents/g-server/draft', SIGNED_IN, undefined, table)).toBe('forward:agents');
    expect(await classOf('POST', '/v1/versioning/agents/g-local/commit', SIGNED_IN, { rev: 1 }, table)).toBe('local:versioning.commit');
    expect(await classOf('GET', '/v1/versioning/instructions/g-local/draft', SIGNED_IN, undefined, table)).toBe('forward:agents');
    expect(await classOf('POST', '/v1/agents/g-local/test-runs', SIGNED_IN, { prompt: 'x' }, table)).toBe('local:agents.testRun');
    expect(await classOf('POST', '/v1/agents/g-server/test-runs', SIGNED_IN, { prompt: 'x' }, table)).toBe('forward:agents');
    expect(await classOf('GET', '/v1/message/usage?conversationId=c-local&messageId=m', SIGNED_IN, undefined, table)).toBe('local:empties.aiUsage');
    expect(await classOf('GET', '/v1/instruction/i-local/usage', SIGNED_IN, undefined, table)).toBe('forward:instructions');
    expect(await classOf('GET', '/v1/instruction/i-server/usage', SIGNED_IN, undefined, table)).toBe('forward:instructions');
    expect(await classOf('GET', '/v1/instruction/version?instructionId=i-local&version=1', SIGNED_IN, undefined, table)).toBe('local:instructions.version');
    expect(await classOf('GET', '/v1/instruction/version?instructionId=i-server&version=1', SIGNED_IN, undefined, table)).toBe('forward:instructions');
    expect(await classOf('POST', '/v1/instruction', SIGNED_IN, { existingInstructionId: 'i-local', instruction: 'x' }, table)).toBe('local:instructions.create');
    expect(await classOf('POST', '/v1/instruction', SIGNED_IN, { instruction: 'x' }, table)).toBe('forward:instructions');
    expect(await classOf('DELETE', '/v1/instruction/i-local', SIGNED_IN, undefined, table)).toBe('local:instructions.delete');
    expect(await classOf('DELETE', '/v1/instruction/i-server', SIGNED_IN, undefined, table)).toBe('forward:instructions');
    expect(await classOf('GET', '/v1/parts/p-local', SIGNED_IN, undefined, table)).toBe('local:parts.get');
    expect(await classOf('GET', '/v1/parts/p-local/followers', SIGNED_IN, undefined, table)).toBe('local:parts.followers');
    expect(await classOf('DELETE', '/v1/parts/p-server', SIGNED_IN, undefined, table)).toBe('forward:instructions');
    expect(await classOf('GET', '/v1/versioning/instructions/i-local/versions', SIGNED_IN, undefined, table)).toBe('local:versioning.versions');
    expect(await classOf('PUT', '/v1/versioning/parts/p-local/draft', SIGNED_IN, {}, table)).toBe('local:versioning.draftPut');
    expect(await classOf('PUT', '/v1/versioning/parts/p-server/draft', SIGNED_IN, {}, table)).toBe('forward:agents');
    expect(await classOf('GET', '/v1/versioning/memories/m-local/draft', SIGNED_IN, undefined, table)).toBe('forward:agents');
  });

  it('names what a forwarded route is about', () => {
    expect(featureOf('/v1/attachments')).toBe('attachments');
    expect(featureOf('/v1/connectors/mcp/discover')).toBe('connectors');
    expect(featureOf('/v1/instructions/search')).toBe('instructions');
    expect(featureOf('/v1/memories/m')).toBe('memory');
    expect(featureOf('/v1/conversations')).toBe('chat');
    expect(featureOf('/v1/agents/spec')).toBe('agents');
    expect(featureOf('/v1/store-api-key')).toBe('account');
    expect(hostOnly(request('GET', '/v1/x', LOCAL))).toBe(true);
    expect(hostOnly(request('GET', '/v1/x', SIGNED_IN))).toBe(false);
  });
});
