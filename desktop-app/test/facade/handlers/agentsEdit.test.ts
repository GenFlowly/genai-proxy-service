import { AgentCatalog, loadBundledAgents } from '../../../src/facade/handlers/agents';
import { agentsEditHandlers, VersionRecord } from '../../../src/facade/handlers/agentsEdit';
import type { Handler, HostIdentity } from '../../../src/facade/types';
import { call, expectShape, fakeRequest, proxyShape, tempStore } from './fakeRequest';

const CODE = (over: Record<string, unknown> = {}) => JSON.stringify({ agent: 'codex', workspace: 'repo', input_template: '{original_query}', ...over });

/** The editor's create request for a one-step Code agent. */
const createBody = (over: Record<string, unknown> = {}) => ({
  name: 'Fix the build',
  maxIterations: 1,
  entryPoint: 'new-1',
  edges: JSON.stringify({ edges: [{ from: 'new-1', to: '__end__' }] }),
  layout: JSON.stringify({ positions: { 'new-1': { x: 10, y: 20 }, __end__: { x: 10, y: 200 } } }),
  category: 'CODE',
  nodes: [{ tempId: 'new-1', nodeType: 'CODING_AGENT', name: 'Code', config: CODE() }],
  ...over,
});

type AgentBody = { graphId: string; name: string; version: number; maxIterations: number; nodes: { nodeId: string; nodeType: string; name: string; config: string }[]; entryPoint: string; edges: string; layout: string | null; category: string; isSystem: boolean; isDefault: boolean; createdAt: string; updatedAt: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ADA: HostIdentity = { mode: 'cached', user: { id: 'cust_1', name: 'Ada' } };

describe('the agent-editing handlers', () => {
  let t: ReturnType<typeof tempStore>;
  let h: Record<string, Handler>;
  let catalog: AgentCatalog;
  const local = 'local';

  beforeEach(() => {
    t = tempStore();
    catalog = new AgentCatalog(t.store, loadBundledAgents());
    h = agentsEditHandlers(t.store, { catalog });
  });
  afterEach(() => t.cleanup());

  const create = async (over: Record<string, unknown> = {}, partition = local) => {
    const r = await call(h['agents.create'], { body: createBody(over), partition });
    expect(r.status).toBe(200);
    return r.body as AgentBody;
  };

  const revIn = (answer: { body: unknown }): number => (answer.body as { draft: { rev: number } }).draft.rev;

  describe('create, update, delete, fork', () => {
    it("creates a local Code agent under a UUID with the proxy's shape, its steps under fresh ids, as version 1", async () => {
      const agent = await create();
      expectShape(agent, proxyShape('agent'));
      expect(agent.graphId).toMatch(UUID);
      expect(agent).toMatchObject({ name: 'Fix the build', category: 'CODE', isSystem: false, isDefault: false, version: 1, usageCount: 0, maxIterations: 1 });
      expect(agent.nodes).toHaveLength(1);
      expect(agent.nodes[0].nodeId).toMatch(/^NOD[0-9A-F]{12}$/);
      expect(agent.entryPoint).toBe(agent.nodes[0].nodeId);
      expect(JSON.parse(agent.edges)).toEqual({ edges: [{ from: agent.nodes[0].nodeId, to: '__end__' }], conditional_edges: [] });
      expect(JSON.parse(agent.layout!)).toEqual({ positions: { [agent.nodes[0].nodeId]: { x: 10, y: 20 }, __end__: { x: 10, y: 200 } } });
      expect(agent.createdAt).toBe(agent.updatedAt);
      const stored = t.store.agent(local, agent.graphId)!;
      expect(stored).toMatchObject({ origin: 'local', updatedAt: agent.updatedAt });
      expect(t.store.pendingChanges(local).build_agents).toEqual([{ id: agent.graphId }]);
      expect(catalog.get(local, agent.graphId)).toEqual(agent);
      const versions = t.store.versions(local, agent.graphId);
      expect(versions.map((v) => v.version)).toEqual([1]);
      expect((versions[0].spec as VersionRecord)).toMatchObject({ reason: 'CREATED', authorId: 'local', authorName: 'This Mac', message: null, details: {} });
      expectShape((versions[0].spec as VersionRecord).snapshot, proxyShape('editorGraph'));
    });

    it("refuses a create that fails the proxy's checks: bad temp ids as 400s with their codes, a bad agent as the issues, a wrong body as 400", async () => {
      const bad = await call(h['agents.create'], { body: createBody({ nodes: [{ tempId: 'new 1', nodeType: 'CODING_AGENT', name: 'Code', config: CODE() }] }) });
      expect(bad.status).toBe(400);
      expectShape(bad.body, proxyShape('error'));
      expect(bad.body).toMatchObject({ code: 'AGENT_TEMP_ID_INVALID', params: { tempId: 'new 1' } });
      expect((await call(h['agents.create'], { body: createBody({ name: ' ' }) })).body).toMatchObject({ code: 'AGENT_NAME_BLANK' });
      expect((await call(h['agents.create'], { body: createBody({ nodes: [] }) })).body).toMatchObject({ code: 'AGENT_NODES_EMPTY' });
      expect((await call(h['agents.create'], { body: 'nope' })).status).toBe(400);
      const invalid = await call(h['agents.create'], { body: createBody({ nodes: [{ tempId: 'new-1', nodeType: 'CODING_AGENT', name: 'Code', config: CODE({ agent: 'aider', time_limit_minutes: 0 }) }] }) });
      expect(invalid.status).toBe(400);
      expectShape(invalid.body, proxyShape('validationError'));
      expect(invalid.body).toMatchObject({ code: 'CODING_AGENT_UNKNOWN_AGENT', error: expect.stringContaining("not 'aider'") });
      expect((invalid.body as { issues: { code: string }[] }).issues.map((i) => i.code)).toEqual(['CODING_AGENT_UNKNOWN_AGENT', 'AGENT_FLOW_SETTING_OUT_OF_RANGE']);
      expect(t.store.agents(local)).toEqual([]);
    });

    it('refuses an agent with any other kind of step: that needs the account (LOGIN_REQUIRED, feature steps)', async () => {
      const llm = await call(h['agents.create'], { body: createBody({ nodes: [{ tempId: 'new-1', nodeType: 'GENERATION', name: 'Answer', config: '{}' }], category: 'CONVERSATION' }) });
      expect(llm.status).toBe(403);
      expectShape(llm.body, proxyShape('error'));
      expect(llm.body).toEqual({ error: 'Sign in to use steps.', code: 'LOGIN_REQUIRED', params: { feature: 'steps' } });
      const unknown = await call(h['agents.create'], { body: createBody({ nodes: [{ tempId: 'new-1', nodeType: 'RETRIEVAL', name: 'R', config: '{}' }] }) });
      expect(unknown.body).toMatchObject({ code: 'AGENT_NODE_TYPE_UNKNOWN' });
      expect(t.store.agents(local)).toEqual([]);
    });

    it("updates with the proxy's partial request: patches, added and removed steps, graph fields; the next version, stamped", async () => {
      const agent = await create();
      const first = agent.nodes[0].nodeId;
      const r = await call(h['agents.update'], {
        method: 'PUT',
        body: {
          name: 'Fix and test',
          maxIterations: 2,
          nodes: [{ nodeId: first, name: 'Plan', config: CODE({ output_key: 'plan' }) }],
          addNodes: [{ tempId: 'new-2', nodeType: 'CODING_AGENT', name: 'Test', config: CODE({ input_template: 'Test {plan}', agent: 'claude-code' }) }],
          edges: JSON.stringify({ edges: [{ from: first, to: 'new-2' }, { from: 'new-2', to: '__end__' }] }),
          layout: JSON.stringify({ positions: { [first]: { x: 0, y: 0 }, 'new-2': { x: 0, y: 100 } } }),
          inputName: ' Task ',
        },
      }, { graphId: agent.graphId });
      expect(r.status).toBe(200);
      expectShape(r.body, proxyShape('agent'));
      const updated = r.body as AgentBody & { inputName: string };
      expect(updated).toMatchObject({ graphId: agent.graphId, name: 'Fix and test', maxIterations: 2, version: 2, inputName: 'Task', createdAt: agent.createdAt });
      expect(updated.updatedAt > agent.updatedAt).toBe(true);
      expect(updated.nodes.map((n) => n.name)).toEqual(['Plan', 'Test']);
      const second = updated.nodes[1].nodeId;
      expect(second).toMatch(/^NOD/);
      expect(JSON.parse(updated.edges).edges).toEqual([{ from: first, to: second }, { from: second, to: '__end__' }]);
      expect(Object.keys(JSON.parse(updated.layout!).positions)).toEqual([first, second]);
      expect(t.store.versions(local, agent.graphId).map((v) => [v.version, (v.spec as VersionRecord).reason])).toEqual([[1, 'CREATED'], [2, 'COMMITTED']]);

      const removed = await call(h['agents.update'], { method: 'PUT', body: { removeNodeIds: [second], edges: JSON.stringify({ edges: [{ from: first, to: '__end__' }] }) } }, { graphId: agent.graphId });
      expect((removed.body as AgentBody).nodes.map((n) => n.nodeId)).toEqual([first]);
      expect((removed.body as AgentBody).version).toBe(3);
    });

    it('stamps a version after the one it follows, within one millisecond or with the clock set back', async () => {
      const spy = jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2027-01-01T10:00:00.000Z'));
      try {
        const agent = await create();
        const same = await call(h['agents.update'], { method: 'PUT', body: { name: 'Same millisecond' } }, { graphId: agent.graphId });
        spy.mockReturnValue(Date.parse('2026-12-31T10:00:00.000Z'));
        const back = await call(h['agents.update'], { method: 'PUT', body: { name: 'Clock set back' } }, { graphId: agent.graphId });
        const times = [agent.updatedAt, (same.body as AgentBody).updatedAt, (back.body as AgentBody).updatedAt];
        expect(times).toEqual(['2027-01-01T10:00:00.000Z', '2027-01-01T10:00:00.001Z', '2027-01-01T10:00:00.002Z']);
      } finally {
        spy.mockRestore();
      }
    });

    it("refuses updates the proxy refuses: unknown agent 404, a bundled default 403, bad node references 400, a step that needs the account 403", async () => {
      const agent = await create();
      const first = agent.nodes[0].nodeId;
      const missing = await call(h['agents.update'], { method: 'PUT', body: { name: 'x' } }, { graphId: 'nope' });
      expect(missing.status).toBe(404);
      expect(missing.body).toMatchObject({ code: 'AGENT_GRAPH_NOT_FOUND', params: { graphId: 'nope' } });
      const bundled = await call(h['agents.update'], { method: 'PUT', body: { name: 'x' } }, { graphId: 'bundled:codex' });
      expect(bundled.status).toBe(403);
      expect(bundled.body).toMatchObject({ code: 'FORBIDDEN' });
      const put = (body: unknown) => call(h['agents.update'], { method: 'PUT', body }, { graphId: agent.graphId });
      expect((await put({ removeNodeIds: ['nope'] })).body).toMatchObject({ code: 'AGENT_REMOVE_NODE_NOT_IN_GRAPH', params: { nodeId: 'nope', graphId: agent.graphId } });
      expect((await put({ addNodes: [{ tempId: first, nodeType: 'CODING_AGENT', name: 'X' }] })).body).toMatchObject({ code: 'AGENT_ADD_NODE_TEMP_ID_TAKEN' });
      expect((await put({ nodes: [{ nodeId: first, name: 'X' }], removeNodeIds: [first] })).body).toMatchObject({ code: 'AGENT_NODE_REMOVED_AND_PATCHED' });
      expect((await put({ nodes: [{ nodeId: 'nope', name: 'X' }] })).body).toMatchObject({ code: 'AGENT_NODE_NOT_IN_GRAPH' });
      expect((await put({ name: 7 })).body).toMatchObject({ code: 'INVALID_REQUEST_FORMAT' });
      const llm = await put({ addNodes: [{ tempId: 'new-2', nodeType: 'GENERATION', name: 'Answer' }], edges: JSON.stringify({ edges: [{ from: first, to: 'new-2' }, { from: 'new-2', to: '__end__' }] }) });
      expect(llm.status).toBe(403);
      expect(llm.body).toMatchObject({ code: 'LOGIN_REQUIRED', params: { feature: 'steps' } });
      const invalid = await put({ nodes: [{ nodeId: first, config: CODE({ input_template: 'Do {plan}' }) }] });
      expect(invalid.status).toBe(400);
      expect(invalid.body).toMatchObject({ code: 'AGENT_STEP_READS_UNWRITTEN' });
      expect(catalog.get(local, agent.graphId)!.version).toBe(1);
    });

    it('deletes a local agent with 204 and its drafts; a bundled default and an unknown id read as not found', async () => {
      const agent = await create();
      t.store.saveDraft(local, agent.graphId, { rev: 1 });
      const r = await call(h['agents.delete'], { method: 'DELETE' }, { graphId: agent.graphId });
      expect(r.status).toBe(204);
      expect(catalog.get(local, agent.graphId)).toBeNull();
      expect(t.store.draft(local, agent.graphId)).toBeNull();
      expect((await call(h['agents.delete'], { method: 'DELETE' }, { graphId: agent.graphId })).status).toBe(404);
      expect((await call(h['agents.delete'], { method: 'DELETE' }, { graphId: 'bundled:codex' })).status).toBe(404);
      expect(catalog.get(local, 'bundled:codex')).not.toBeNull();
    });

    it("forks a bundled default into a local agent whose name says so, under new ids, as a FORKED version 1 → 201", async () => {
      const r = await call(h['agents.fork'], { method: 'POST' }, { graphId: 'bundled:claude-code' });
      expect(r.status).toBe(201);
      expectShape(r.body, proxyShape('agent'));
      const fork = r.body as AgentBody;
      expect(fork.graphId).toMatch(UUID);
      expect(fork).toMatchObject({ name: 'Claude Code-1-forked', isSystem: false, isDefault: false, version: 1, category: 'CODE' });
      expect(fork.nodes[0].nodeId).not.toBe('code');
      expect(fork.entryPoint).toBe(fork.nodes[0].nodeId);
      expect(JSON.parse(fork.nodes[0].config)).toMatchObject({ agent: 'claude-code' });
      expect(t.store.agent(local, fork.graphId)).toMatchObject({ origin: 'local' });
      expect((t.store.versions(local, fork.graphId)[0].spec as VersionRecord)).toMatchObject({ reason: 'FORKED', details: { forkedFrom: 'bundled:claude-code', forkedFromVersion: '1' } });
      const own = await create();
      expect((await call(h['agents.fork'], { method: 'POST' }, { graphId: own.graphId })).status).toBe(404);
      expect((await call(h['agents.fork'], { method: 'POST' }, { graphId: 'nope' })).status).toBe(404);
    });

    it('keeps each partition to itself, and names the account as the author under a cached identity', async () => {
      const theirs = await create({}, 'cust_1');
      expect(catalog.get(local, theirs.graphId)).toBeNull();
      const r = await call(h['agents.update'], { method: 'PUT', body: { name: 'Renamed' }, partition: 'cust_1', identity: ADA }, { graphId: theirs.graphId });
      expect(r.status).toBe(200);
      expect((t.store.versions('cust_1', theirs.graphId)[1].spec as VersionRecord)).toMatchObject({ authorId: 'cust_1', authorName: 'Ada' });
    });
  });

  describe('checks and specs', () => {
    it("answers the saved agent's validation and a draft's check in the proxy's shape", async () => {
      const agent = await create();
      const saved = await call(h['agents.validation'], {}, { graphId: agent.graphId });
      expect(saved.status).toBe(200);
      expectShape(saved.body, proxyShape('validation'));
      expect(saved.body).toMatchObject({ valid: true, issues: [], warnings: [] });
      expect((saved.body as { readableKeys: Record<string, { key: string }[]> }).readableKeys[agent.nodes[0].nodeId].map((k) => k.key)).toEqual(['original_query', 'current_date']);
      expect((await call(h['agents.validation'], {}, { graphId: 'bundled:codex' })).body).toMatchObject({ valid: true });
      expect((await call(h['agents.validation'], {}, { graphId: 'nope' })).status).toBe(404);

      const draft = await call(h['agents.check'], { body: { graph: { name: 'Draft', entryPoint: 'new-1', edges: '{"edges":[{"from":"new-1","to":"__end__"}]}', nodes: [{ nodeId: 'new-1', nodeType: 'GENERATION', name: 'Answer' }] } } });
      expect(draft.status).toBe(200);
      expectShape(draft.body, proxyShape('validation'));
      expect(draft.body).toMatchObject({ valid: false, issues: [{ stepId: 'new-1', field: 'nodeType', code: 'LOGIN_REQUIRED', params: { feature: 'steps' }, message: 'Sign in to use steps.' }] });
      expect((await call(h['agents.check'], { body: { graph: { name: 'x' } } })).status).toBe(400);
    });

    it('renders a spec, checks spec text, and imports and exports a coding-only spec as the same agent', async () => {
      const agent = await create();
      const graph = { name: agent.name, category: 'CODE', maxIterations: agent.maxIterations, entryPoint: agent.entryPoint, edges: agent.edges, nodes: agent.nodes };
      const yaml = await call(h['agents.spec'], { body: { graph, format: 'yaml' } });
      expect(yaml.status).toBe(200);
      expectShape(yaml.body, proxyShape('specRender'));
      const { spec, stepIds } = yaml.body as { spec: string; stepIds: Record<string, string> };
      expect(spec).toContain('specVersion: 1');
      expect(spec).toContain('type: CODING_AGENT');
      expect(stepIds).toEqual({ code: agent.nodes[0].nodeId });
      expect((await call(h['agents.spec'], { body: { graph, format: 'xml' } })).body).toMatchObject({ code: 'AGENT_SPEC_FORMAT_INVALID' });

      const checked = await call(h['agents.specValidate'], { body: { spec, format: 'yaml', stepIds } });
      expect(checked.status).toBe(200);
      expectShape(checked.body, proxyShape('specCheck'));
      expect(checked.body).toMatchObject({ valid: true, issues: [], graph: { entryPoint: agent.entryPoint, nodes: [{ nodeId: agent.nodes[0].nodeId, nodeType: 'CODING_AGENT' }] } });
      const broken = await call(h['agents.specValidate'], { body: { spec: spec.replace('agent: codex', 'agent: aider') } });
      expect(broken.body).toMatchObject({ valid: false, issues: [{ stepId: 'code', field: 'agent', code: 'CODING_AGENT_UNKNOWN_AGENT', line: expect.any(Number) }], graph: null });
      expect((await call(h['agents.specValidate'], { body: { format: 'yaml' } })).body).toMatchObject({ code: 'MISSING_PARAMETER', params: { name: 'spec' } });

      const exported = await h['agents.export'](
        fakeRequest({ query: { format: 'yaml' } }), { graphId: agent.graphId },
      );
      expect(exported.status).toBe(200);
      expect(exported.headers.get('content-type')).toBe('application/yaml');
      expect(exported.headers.get('content-disposition')).toBe('attachment; filename="fix-the-build.agent.yaml"');
      const text = await exported.text();
      expect(text).toBe(spec);

      const imported = await call(h['agents.import'], { body: { spec: text, format: 'yaml' } });
      expect(imported.status).toBe(200);
      expectShape(imported.body, proxyShape('importAgent'));
      const copy = (imported.body as { agent: AgentBody }).agent;
      expect(copy.graphId).not.toBe(agent.graphId);
      expect(copy.graphId).toMatch(UUID);
      expect(copy.nodes[0].nodeId).not.toBe(agent.nodes[0].nodeId);
      expect(copy).toMatchObject({ name: agent.name, category: 'CODE', version: 1 });
      expect(JSON.parse(copy.nodes[0].config)).toEqual(JSON.parse(agent.nodes[0].config));
      expect((t.store.versions(local, copy.graphId)[0].spec as VersionRecord).reason).toBe('IMPORTED');
      const again = await call(h['agents.spec'], { body: { graph: { ...graph, entryPoint: copy.entryPoint, edges: copy.edges, nodes: copy.nodes }, format: 'yaml' } });
      expect((again.body as { spec: string }).spec).toBe(text);

      const json = await h['agents.export'](fakeRequest({ query: { format: 'json' } }), { graphId: agent.graphId });
      expect(json.headers.get('content-type')).toBe('application/json');
      expect(JSON.parse(await json.text())).toMatchObject({ specVersion: 1, name: agent.name, category: 'code' });
      expect((await h['agents.export'](fakeRequest({ query: { format: 'toml' } }), { graphId: agent.graphId })).status).toBe(400);
      expect((await h['agents.export'](fakeRequest(), { graphId: 'nope' })).status).toBe(404);
    });

    it("refuses an import the proxy refuses: a spec with issues as all of them, an LLM step as the account; nothing is written", async () => {
      const bad = await call(h['agents.import'], { body: { spec: 'specVersion: 1\nsteps: []\n' } });
      expect(bad.status).toBe(400);
      expectShape(bad.body, proxyShape('validationError'));
      expect((bad.body as { issues: { code: string }[] }).issues.map((i) => i.code)).toEqual(['AGENT_SPEC_NAME_MISSING', 'AGENT_SPEC_STEPS_MISSING']);
      const llm = await call(h['agents.import'], { body: { spec: 'specVersion: 1\nname: Chat\nsteps:\n  - id: a\n    type: GENERATION\nroutes:\n  - { from: START, to: a }\n' } });
      expect(llm.status).toBe(403);
      expect(llm.body).toMatchObject({ code: 'LOGIN_REQUIRED', params: { feature: 'steps' } });
      expect((await call(h['agents.import'], { body: { spec: '{}', format: 'ini' } })).body).toMatchObject({ code: 'AGENT_SPEC_FORMAT_INVALID' });
      expect(t.store.agents(local)).toEqual([]);
    });
  });

  describe('drafts and versions', () => {
    const at = (entityId: string, extra: Record<string, string> = {}) => ({ type: 'agents', entityId, ...extra });

    it('keeps your draft: none at first, saved with a new number each time, read back, discarded; 409 when it moved', async () => {
      const agent = await create();
      const none = await call(h['versioning.draftGet'], {}, at(agent.graphId));
      expect(none.status).toBe(200);
      expectShape(none.body, proxyShape('draft'));
      expect(none.body).toEqual({ publishedVersion: 1, draft: null, snapshot: null });

      const snapshot = { name: 'Renamed', category: 'CODE', maxIterations: 1, entryPoint: agent.entryPoint, edges: agent.edges, nodes: agent.nodes.map((n) => ({ nodeId: n.nodeId, nodeType: n.nodeType, name: n.name, config: n.config })), layout: null };
      const saved = await call(h['versioning.draftPut'], { method: 'PUT', body: { baseVersion: 1, rev: null, snapshot } }, at(agent.graphId));
      expect(saved.status).toBe(200);
      expectShape(saved.body, proxyShape('draft'));
      expectShape((saved.body as { draft: unknown }).draft, proxyShape('versionDraftSummary'));
      expect(saved.body).toMatchObject({ publishedVersion: 1, draft: { baseVersion: 1, rev: expect.any(Number), restoredFrom: null }, snapshot: { ...snapshot, inputName: null } });
      const stale = await call(h['versioning.draftPut'], { method: 'PUT', body: { baseVersion: 1, rev: null, snapshot } }, at(agent.graphId));
      expect(stale.status).toBe(409);
      expect(stale.body).toMatchObject({ code: 'VERSION_DRAFT_CHANGED' });
      const next = await call(h['versioning.draftPut'], { method: 'PUT', body: { baseVersion: 1, rev: revIn(saved), snapshot: { ...snapshot, name: 'Renamed twice' } } }, at(agent.graphId));
      expect(next.body).toMatchObject({ snapshot: { name: 'Renamed twice' } });
      expect(revIn(next)).not.toBe(revIn(saved));
      expect((await call(h['versioning.draftGet'], {}, at(agent.graphId))).body).toMatchObject({ draft: { rev: revIn(next) }, snapshot: { name: 'Renamed twice' } });
      expect((await call(h['versioning.draftPut'], { method: 'PUT', body: { baseVersion: 1, rev: revIn(next), snapshot: { name: 'x' } } }, at(agent.graphId))).body).toMatchObject({ code: 'VERSION_DRAFT_INVALID' });
      expect(catalog.get(local, agent.graphId)!.name).toBe('Fix the build');

      const wrongRev = await call(h['versioning.draftDelete'], { method: 'DELETE', query: { rev: String(revIn(saved)) } }, at(agent.graphId));
      expect(wrongRev.status).toBe(409);
      const gone = await call(h['versioning.draftDelete'], { method: 'DELETE', query: { rev: String(revIn(next)) } }, at(agent.graphId));
      expect(gone.body).toEqual({ publishedVersion: 1, draft: null, snapshot: null });
      expect((await call(h['versioning.draftGet'], {}, at(agent.graphId))).body).toMatchObject({ draft: null });
    });

    it('refuses drafts of what you can only read, of unknown agents, and of other kinds of item', async () => {
      const bundled = await call(h['versioning.draftGet'], {}, at('bundled:codex'));
      expect(bundled.body).toEqual({ publishedVersion: 1, draft: null, snapshot: null });
      const put = await call(h['versioning.draftPut'], { method: 'PUT', body: { baseVersion: 1, rev: null, snapshot: {} } }, at('bundled:codex'));
      expect(put.status).toBe(403);
      expect(put.body).toMatchObject({ code: 'VERSION_NOT_EDITABLE' });
      expect((await call(h['versioning.draftGet'], {}, at('nope'))).status).toBe(404);
      expect((await call(h['versioning.draftGet'], {}, at('nope'))).body).toMatchObject({ code: 'VERSION_ITEM_NOT_FOUND' });
      const instructions = await call(h['versioning.versions'], {}, { type: 'instructions', entityId: 'i1' });
      expect(instructions.status).toBe(403);
      expect(instructions.body).toMatchObject({ code: 'LOGIN_REQUIRED', params: { feature: 'account' } });
      expect((await call(h['versioning.versions'], { identity: ADA, partition: 'cust_1' }, { type: 'memories', entityId: 'm1' })).body).toMatchObject({ code: 'OFFLINE' });
    });

    it('lists versions newest first with your draft, gets one with its text, pages with before and limit', async () => {
      const agent = await create();
      await call(h['agents.update'], { method: 'PUT', body: { name: 'Second' } }, { graphId: agent.graphId });
      await call(h['agents.update'], { method: 'PUT', body: { name: 'Third' } }, { graphId: agent.graphId });
      const snapshot = { ...JSON.parse(JSON.stringify({ name: 'Draft', maxIterations: 1, entryPoint: agent.entryPoint, edges: agent.edges, nodes: agent.nodes })) };
      await call(h['versioning.draftPut'], { method: 'PUT', body: { baseVersion: 3, rev: null, snapshot } }, at(agent.graphId));

      const history = await call(h['versioning.versions'], {}, at(agent.graphId));
      expect(history.status).toBe(200);
      expectShape(history.body, proxyShape('versionHistory'));
      expect(history.body).toMatchObject({ type: 'agents', entityId: agent.graphId, publishedVersion: 3, nextBefore: null, draft: { baseVersion: 3, rev: expect.any(Number) } });
      const versions = (history.body as { versions: { version: number; reason: string; authorId: string; createdAt: string }[] }).versions;
      expect(versions.map((v) => [v.version, v.reason, v.authorId])).toEqual([[3, 'COMMITTED', 'local'], [2, 'COMMITTED', 'local'], [1, 'CREATED', 'local']]);
      expect(versions[0].createdAt > versions[2].createdAt).toBe(true);

      const page = await call(h['versioning.versions'], { query: { limit: '2' } }, at(agent.graphId));
      expect(page.body).toMatchObject({ nextBefore: 2 });
      expect((page.body as { versions: { version: number }[] }).versions.map((v) => v.version)).toEqual([3, 2]);
      const rest = await call(h['versioning.versions'], { query: { limit: '2', before: '2' } }, at(agent.graphId));
      expect((rest.body as { versions: { version: number }[] }).versions.map((v) => v.version)).toEqual([1]);

      const one = await call(h['versioning.version'], {}, at(agent.graphId, { version: '2' }));
      expect(one.status).toBe(200);
      expectShape(one.body, proxyShape('versionDetail'));
      expectShape((one.body as { snapshot: unknown }).snapshot, proxyShape('editorGraph'));
      expect(one.body).toMatchObject({ summary: { version: 2, reason: 'COMMITTED' }, snapshot: { name: 'Second' }, text: expect.stringContaining('name: Second') });
      expect((await call(h['versioning.version'], {}, at(agent.graphId, { version: '9' }))).status).toBe(404);
      expect((await call(h['versioning.version'], {}, at(agent.graphId, { version: 'x' }))).status).toBe(400);

      const bundled = await call(h['versioning.versions'], {}, at('bundled:codex'));
      expect(bundled.body).toMatchObject({ publishedVersion: 1, versions: [{ version: 1, reason: 'BASELINE', authorId: 'system' }], draft: null });
      expect((await call(h['versioning.version'], {}, at('bundled:codex', { version: '1' }))).body).toMatchObject({ snapshot: { name: 'Codex' } });
    });

    it('restores an older version into your draft, and commit makes the draft the next version, RESTORED when it came from one', async () => {
      const agent = await create();
      await call(h['agents.update'], { method: 'PUT', body: { name: 'Second' } }, { graphId: agent.graphId });
      const restored = await call(h['versioning.restore'], { method: 'POST', body: { version: 1, rev: null } }, at(agent.graphId));
      expect(restored.status).toBe(200);
      expectShape(restored.body, proxyShape('draft'));
      expect(restored.body).toMatchObject({ publishedVersion: 2, draft: { baseVersion: 2, rev: expect.any(Number), restoredFrom: 1 }, snapshot: { name: 'Fix the build' } });
      expect(catalog.get(local, agent.graphId)!.name).toBe('Second');
      expect((await call(h['versioning.restore'], { method: 'POST', body: { version: 1, rev: null } }, at(agent.graphId))).status).toBe(409);
      expect((await call(h['versioning.restore'], { method: 'POST', body: { version: 7, rev: 1 } }, at(agent.graphId))).status).toBe(404);
      expect((await call(h['versioning.restore'], { method: 'POST', body: { version: 1, rev: null } }, at('bundled:codex'))).status).toBe(403);

      expect((await call(h['versioning.commit'], { method: 'POST', body: { rev: 2 } }, at(agent.graphId))).status).toBe(409);
      const committed = await call(h['versioning.commit'], { method: 'POST', body: { rev: revIn(restored), message: ' Back to the first ' } }, at(agent.graphId));
      expect(committed.status).toBe(200);
      expectShape(committed.body, proxyShape('commit'));
      expect(committed.body).toEqual({ version: 3 });
      expect(catalog.get(local, agent.graphId)).toMatchObject({ name: 'Fix the build', version: 3 });
      expect(t.store.draft(local, agent.graphId)).toBeNull();
      expect((t.store.versions(local, agent.graphId)[2].spec as VersionRecord)).toMatchObject({ reason: 'RESTORED', message: 'Back to the first', details: { restoredFrom: '1' } });
      const nothing = await call(h['versioning.commit'], { method: 'POST', body: { rev: 1 } }, at(agent.graphId));
      expect(nothing.status).toBe(400);
      expect(nothing.body).toMatchObject({ code: 'VERSION_NOTHING_TO_COMMIT', params: { version: '3' } });
    });

    it("refuses to commit a draft from before the latest version, or one that fails the agent's rules", async () => {
      const agent = await create();
      const snapshot = { name: 'Draft', maxIterations: 1, entryPoint: agent.entryPoint, edges: agent.edges, nodes: agent.nodes };
      const first = revIn(await call(h['versioning.draftPut'], { method: 'PUT', body: { baseVersion: 1, rev: null, snapshot } }, at(agent.graphId)));
      await call(h['agents.update'], { method: 'PUT', body: { name: 'Second' } }, { graphId: agent.graphId });
      const behind = await call(h['versioning.commit'], { method: 'POST', body: { rev: first } }, at(agent.graphId));
      expect(behind.status).toBe(409);
      expect(behind.body).toMatchObject({ code: 'VERSION_CHANGED_SINCE_DRAFT', params: { base: '1', current: '2' } });
      const bad = { ...snapshot, nodes: [{ ...agent.nodes[0], config: '{"agent":"codex"}' }] };
      const second = revIn(await call(h['versioning.draftPut'], { method: 'PUT', body: { baseVersion: 2, rev: first, snapshot: bad } }, at(agent.graphId)));
      const invalid = await call(h['versioning.commit'], { method: 'POST', body: { rev: second } }, at(agent.graphId));
      expect(invalid.status).toBe(400);
      expect(invalid.body).toMatchObject({ code: 'CODING_AGENT_NO_WORKSPACE' });
      const llm = { ...snapshot, nodes: [{ nodeId: agent.nodes[0].nodeId, nodeType: 'GENERATION', name: 'Answer', config: '{}' }] };
      const third = revIn(await call(h['versioning.draftPut'], { method: 'PUT', body: { baseVersion: 2, rev: second, snapshot: llm } }, at(agent.graphId)));
      const account = await call(h['versioning.commit'], { method: 'POST', body: { rev: third } }, at(agent.graphId));
      expect(account.status).toBe(403);
      expect(account.body).toMatchObject({ code: 'LOGIN_REQUIRED' });
      expect(catalog.get(local, agent.graphId)!.version).toBe(2);
    });
  });

  describe('Try it', () => {
    const body = (agentId: string) => ({ aiConfig: [], prompt: { instructionId: '', instructionVersion: '', prompt: 'Fix the tests' }, conversationId: '', client: 'REACT_APP', agentId, testRun: true });

    it('answers 501 NOT_IMPLEMENTED_LOCALLY without an orchestrator, 404 for an unknown agent, 400 without one', async () => {
      const r = await call(h['agents.testRun'], { body: body('bundled:codex') });
      expect(r.status).toBe(501);
      expectShape(r.body, proxyShape('error'));
      expect(r.body).toMatchObject({ code: 'NOT_IMPLEMENTED_LOCALLY' });
      expect((await call(h['agents.testRun'], { body: body('nope') })).status).toBe(404);
      expect((await call(h['agents.testRun'], { body: { testRun: true } })).body).toMatchObject({ code: 'MISSING_PARAMETER', params: { name: 'agentId' } });
    });

    it('delegates to the injected run with the agent, the prompt and the request', async () => {
      const startTestRun = jest.fn(async (spec: { graphId: string }, prompt: string) => new Response(`${spec.graphId}:${prompt}`, { status: 200 }));
      const withRunner = agentsEditHandlers(t.store, { catalog, startTestRun });
      const agent = await create();
      const response = await withRunner['agents.testRun'](fakeRequest({ body: body(agent.graphId) }), {});
      expect(await response.text()).toBe(`${agent.graphId}:Fix the tests`);
      expect(startTestRun).toHaveBeenCalledTimes(1);
      expect(startTestRun.mock.calls[0][0]).toEqual(catalog.get(local, agent.graphId));
      expect((startTestRun.mock.calls[0] as unknown[])[2]).toMatchObject({ partition: local });
    });
  });
});
