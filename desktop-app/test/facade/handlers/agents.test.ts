import fs from 'fs';
import os from 'os';
import path from 'path';
import { AgentCatalog, agentHandlers, DEFAULT_BUNDLED_AGENTS_DIR, hasCodingStep, isAgentSpec, loadBundledAgents } from '../../../src/facade/handlers/agents';
import type { Handler } from '../../../src/facade/types';
import { call, expectShape, proxyShape, tempStore } from './fakeRequest';

const localAgent = (graphId: string, name: string, nodeType = 'CODING_AGENT') => ({
  graphId, name, isDefault: false, entryPoint: 'code', maxIterations: 1, edges: '{"edges":[{"from":"code","to":"__end__"}]}',
  nodes: [{ nodeId: 'code', nodeType, name, config: '{"agent":"codex","workspace":"repo","input_template":"{original_query}"}' }],
});

describe('the bundled agents', () => {
  it('ship one per CLI, each a valid Code agent with a stable id and a single Coding agent step', () => {
    const files = fs.readdirSync(DEFAULT_BUNDLED_AGENTS_DIR).filter((f) => f.endsWith('.json')).sort();
    expect(files).toEqual(['claude-code.json', 'codex.json', 'opencode.json']);
    for (const file of files) {
      const parsed: unknown = JSON.parse(fs.readFileSync(path.join(DEFAULT_BUNDLED_AGENTS_DIR, file), 'utf8'));
      expect(isAgentSpec(parsed)).toBe(true);
      expectShape(parsed, proxyShape('agent'));
    }
    const agents = loadBundledAgents();
    expect(agents.map((a) => a.graphId)).toEqual(['bundled:claude-code', 'bundled:codex', 'bundled:opencode']);
    expect(agents.map((a) => a.name)).toEqual(['Claude Code', 'Codex', 'OpenCode']);
    for (const agent of agents) {
      expect(agent.nodes).toHaveLength(1);
      expect(agent.nodes[0].nodeType).toBe('CODING_AGENT');
      expect(agent.entryPoint).toBe(agent.nodes[0].nodeId);
      const config = JSON.parse(agent.nodes[0].config) as Record<string, unknown>;
      expect(config.agent).toBe(agent.graphId.slice('bundled:'.length));
      expect(typeof config.workspace).toBe('string');
      expect((config.workspace as string).trim()).not.toBe('');
      expect(config.model).toBeUndefined();
      expect(config.max_level).toBeUndefined();
      expect(JSON.parse(agent.edges)).toEqual({ edges: [{ from: 'code', to: '__end__' }] });
      expect(agent).toMatchObject({ category: 'CODE', isSystem: true, isDefault: false, version: 1, usageCount: 0 });
    }
  });

  it('refuses a bundle that is not an agent, loudly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundled-'));
    try {
      fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify({ graphId: 'bundled:bad', name: 'Bad' }));
      expect(() => loadBundledAgents(dir)).toThrow(/not an agent/);
      fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify(localAgent('mine', 'Mine')));
      expect(() => loadBundledAgents(dir)).toThrow(/bundled:/);
      fs.writeFileSync(path.join(dir, 'bad.json'), JSON.stringify(localAgent('bundled:llm', 'LLM', 'LLM')));
      expect(() => loadBundledAgents(dir)).toThrow(/Coding agent step/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('the agent handlers', () => {
  let t: ReturnType<typeof tempStore>;
  let h: Record<string, Handler>;
  let catalog: AgentCatalog;
  const local = 'local';

  beforeEach(() => {
    t = tempStore();
    catalog = new AgentCatalog(t.store, loadBundledAgents());
    h = agentHandlers(catalog);
  });
  afterEach(() => t.cleanup());

  it('lists the bundled defaults first, then the local Code agents, then the account\'s cached ones, in the proxy\'s shape', async () => {
    t.store.putAgent(local, { id: 'cached-1', spec: { ...localAgent('cached-1', 'Account agent'), isSystem: true, category: 'CODE' }, origin: 'account' });
    t.store.putAgent(local, { id: 'cached-2', spec: { ...localAgent('cached-2', 'Account chat agent', 'LLM'), isSystem: true, category: 'CONVERSATION' }, origin: 'account' });
    t.store.putAgent(local, { id: 'local-1', spec: localAgent('local-1', 'Mine'), origin: 'local' });
    t.store.putAgent(local, { id: 'broken', spec: { graphId: 'broken' }, origin: 'local' });
    t.store.putAgent('cust_1', { id: 'theirs', spec: localAgent('theirs', 'Theirs'), origin: 'local' });
    const all = await call(h['agents.list']);
    expect(all.status).toBe(200);
    expectShape(all.body, proxyShape('agents'));
    const agents = (all.body as { agents: { graphId: string; category: string; isSystem: boolean }[] }).agents;
    expect(agents.map((a) => a.graphId)).toEqual(['bundled:claude-code', 'bundled:codex', 'bundled:opencode', 'local-1', 'cached-2', 'cached-1']);
    expect(agents.find((a) => a.graphId === 'local-1')).toMatchObject({ category: 'CODE', isSystem: false, version: 1, usageCount: 0, lastUsedAt: null, isTemplate: false, layout: null, inputName: null, requestType: null });
    const code = (await call(h['agents.list'], { query: { category: 'code' } })).body as { agents: { graphId: string }[] };
    expect(code.agents.map((a) => a.graphId)).toEqual(['bundled:claude-code', 'bundled:codex', 'bundled:opencode', 'local-1', 'cached-1']);
    const theirs = (await call(h['agents.list'], { partition: 'cust_1' })).body as { agents: { graphId: string }[] };
    expect(theirs.agents.map((a) => a.graphId)).toEqual(['bundled:claude-code', 'bundled:codex', 'bundled:opencode', 'theirs']);
  });

  it('gets one by id, bundled or stored, and refuses an unknown one with the proxy\'s code', async () => {
    t.store.putAgent(local, { id: 'local-1', spec: localAgent('local-1', 'Mine'), origin: 'local' });
    const bundled = await call(h['agents.get'], {}, { graphId: 'bundled:codex' });
    expect(bundled.status).toBe(200);
    expectShape(bundled.body, proxyShape('agent'));
    expect(bundled.body).toMatchObject({ graphId: 'bundled:codex', name: 'Codex' });
    expect((await call(h['agents.get'], {}, { graphId: 'local-1' })).body).toMatchObject({ graphId: 'local-1', category: 'CODE' });
    const missing = await call(h['agents.get'], {}, { graphId: 'nope' });
    expect(missing.status).toBe(404);
    expectShape(missing.body, proxyShape('error'));
    expect(missing.body).toMatchObject({ code: 'AGENT_GRAPH_NOT_FOUND', params: { graphId: 'nope' } });
    expect((await call(h['agents.get'], { partition: 'cust_1' }, { graphId: 'local-1' })).status).toBe(404);
    expect(catalog.name(local, 'bundled:opencode')).toBe('OpenCode');
    expect(catalog.name(local, 'local-1')).toBe('Mine');
    expect(catalog.name(local, 'nope')).toBeNull();
    expect(hasCodingStep(localAgent('x', 'x', 'LLM'))).toBe(false);
  });
});
