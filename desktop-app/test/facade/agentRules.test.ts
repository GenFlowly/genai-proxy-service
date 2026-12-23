import { EditorGraph, checkAgent, issueOf, needsAccount, tempIdProblem, categoryOf } from '../../src/facade/agentRules';
import fixtures from './fixtures/agentRules.json';

type Issue = { stepId: string | null; field: string | null; code: string | null; params: Record<string, string> | null; message: string };

/** The proxy test's harness: PLAN (LLM) → CODE (coding) → Z (LLM), with the coding step's config under test. */
function harness(codingConfig: string, extra: Record<string, { type: string; config: string }> = {}, edges?: string, entryPoint?: string): EditorGraph {
  const h = fixtures.harness;
  const nodes = h.nodeIds.map((id) => ({
    nodeId: id,
    nodeType: (h.nodeTypes as Record<string, string>)[id],
    name: id,
    config: id === 'CODE' ? codingConfig : (h.configs as Record<string, string>)[id],
  }));
  for (const [id, n] of Object.entries(extra)) nodes.push({ nodeId: id, nodeType: n.type, name: id, config: n.config });
  return { name: 'Harness', maxIterations: h.maxIterations, entryPoint: entryPoint ?? h.entryPoint, edges: edges ?? h.edges, nodes };
}

const codingIssues = (graph: EditorGraph): Issue[] => checkAgent(graph).issues.filter((i) => !needsAccount(i)) as Issue[];
const triple = (i: Issue) => [i.field, i.code, i.params];

describe("the proxy's Coding agent step rules, on this Mac", () => {
  it("accepts a Coding agent step on the main path, with or without its optional settings (the proxy's accepted cases)", () => {
    for (const config of fixtures.accepted.configs) {
      const check = checkAgent(harness(config));
      expect(codingIssues(harness(config))).toEqual([]);
      // The harness's LLM steps are the account's: the only thing left to say is that.
      expect(check.issues.map((i) => [i.stepId, i.code])).toEqual([['PLAN', 'LOGIN_REQUIRED'], ['Z', 'LOGIN_REQUIRED']]);
      expect(check.issues.every((i) => i.params?.feature === 'steps')).toBe(true);
    }
  });

  it("checks a Coding agent step's settings, each on its field with its code and params", () => {
    const issues = codingIssues(harness(fixtures.settings.config)).filter((i) => i.stepId === 'CODE');
    expect(issues.map(triple)).toEqual(fixtures.settings.issues.map((i) => [i.field, i.code, i.params]));
    expect(issues[0].message).toBe(fixtures.settings.firstMessage);
    for (const minutes of fixtures.settings.badTimeLimits) {
      const config = fixtures.goodCoding.replace('"time_limit_minutes":30', `"time_limit_minutes":${minutes}`);
      expect(codingIssues(harness(config)).map((i) => i.code)).toEqual(['AGENT_FLOW_SETTING_OUT_OF_RANGE']);
    }
    expect(codingIssues(harness('{}')).map((i) => i.code)).toEqual(fixtures.settings.emptyConfigCodes);
  });

  it('refuses a Coding agent step inside a For each, a Loop and a Parallel step, naming the flow step and the branch', () => {
    for (const c of fixtures.inFlowStep.cases) {
      const graph = harness(fixtures.inFlowStep.codingConfig, {
        A: { type: 'GENERATION', config: '{"output_key":"facts"}' },
        [c.flowId]: { type: c.flowType, config: c.flowConfig },
      }, `{"edges":[{"from":"PLAN","to":"${c.flowId}"},{"from":"${c.flowId}","to":"Z"},{"from":"Z","to":"__end__"}]}`);
      const inFlow = checkAgent(graph).issues.filter((i) => i.code === 'CODING_AGENT_IN_FLOW_STEP');
      expect(inFlow.map((i) => i.params)).toEqual([c.params]);
      expect(inFlow[0].stepId).toBe(c.flowId);
      expect(inFlow[0].field).toBe('config');
      if ('message' in c) expect(inFlow[0].message).toBe(c.message);
    }
  });

  it("accepts the coding-only agents this Mac makes, and says what each step can read", () => {
    for (const a of fixtures.local.accepted) {
      const check = checkAgent({ name: a.name, maxIterations: 10, entryPoint: a.entryPoint, edges: a.edges, nodes: a.nodes });
      expect(check).toMatchObject({ valid: true, issues: [], warnings: [] });
    }
    const two = fixtures.local.accepted[1];
    const keys = checkAgent({ name: two.name, maxIterations: 10, entryPoint: two.entryPoint, edges: two.edges, nodes: two.nodes }).readableKeys;
    expect(keys.plan.map((k) => k.key)).toEqual(['original_query', 'current_date']);
    expect(keys.fix.map((k) => [k.key, k.label, k.sourceStepId, k.sourceType])).toEqual([
      ['original_query', 'Prompt', null, 'BUILTIN'],
      ['current_date', "Today's date", null, 'BUILTIN'],
      ['plan', 'Plan', 'plan', 'CODING_AGENT'],
    ]);
  });

  it('refuses what the proxy refuses, with its codes: the account for other steps, unwritten reads, broken edges, cycles, bad configs', () => {
    for (const r of fixtures.local.refused) {
      const check = checkAgent({ name: r.name, maxIterations: 'maxIterations' in r ? (r.maxIterations as number) : 10, entryPoint: r.entryPoint, edges: r.edges, nodes: r.nodes });
      expect(check.valid).toBe(false);
      expect(check.issues.map((i) => i.code)).toEqual(r.codes);
      if ('params' in r) expect(check.issues[0].params).toEqual(r.params);
    }
  });

  it("fills a message's params the way the proxy's errorResponse does", () => {
    expect(issueOf('AGENT_FLOW_SETTING_OUT_OF_RANGE', { nodeId: 'CODE', setting: 'time_limit_minutes', min: 1, max: 60 }, { stepId: 'CODE', field: 'time_limit_minutes' })).toEqual({
      stepId: 'CODE', field: 'time_limit_minutes', line: null, code: 'AGENT_FLOW_SETTING_OUT_OF_RANGE',
      message: "Node 'CODE': time_limit_minutes must be a whole number from 1 to 60.",
      params: { nodeId: 'CODE', setting: 'time_limit_minutes', min: '1', max: '60' },
    });
    expect(issueOf('AGENT_NODES_EMPTY').params).toBeNull();
  });

  it("checks a create request's temp ids as the proxy does", () => {
    expect(tempIdProblem([{ tempId: 'new-1', nodeType: 'CODING_AGENT', name: 'Code' }])).toBeNull();
    expect(tempIdProblem([{ tempId: 'new 1', nodeType: 'CODING_AGENT', name: 'Code' }])).toEqual({ code: 'AGENT_TEMP_ID_INVALID', params: { tempId: 'new 1' } });
    expect(tempIdProblem([{ tempId: '__end__', nodeType: 'CODING_AGENT', name: 'Code' }])).toEqual({ code: 'AGENT_TEMP_ID_RESERVED', params: {} });
    expect(tempIdProblem([{ tempId: 'a', nodeType: 'CODING_AGENT', name: 'A' }, { tempId: 'a', nodeType: 'CODING_AGENT', name: 'B' }])).toEqual({ code: 'AGENT_TEMP_ID_DUPLICATE', params: { tempId: 'a' } });
    expect(tempIdProblem([{ tempId: 'a', name: 'A' }])).toEqual({ code: 'AGENT_NODE_TYPE_MISSING', params: { tempId: 'a' } });
    expect(tempIdProblem([{ tempId: 'a', nodeType: 'CODING_AGENT', name: ' ' }])).toEqual({ code: 'AGENT_NODE_NAME_MISSING', params: { tempId: 'a' } });
    expect(tempIdProblem([{ tempId: 'a', nodeType: 'RETRIEVAL', name: 'A' }])).toMatchObject({ code: 'AGENT_NODE_TYPE_UNKNOWN', params: { node: 'a', nodeType: 'RETRIEVAL' } });
  });

  it('resolves the category as the proxy does: CODE with a Coding agent step, never CODE without one', () => {
    expect(categoryOf(['CODING_AGENT'], 'conversation')).toBe('CODE');
    expect(categoryOf(['GENERATION'], 'CODE')).toBe('CONVERSATION');
    expect(categoryOf(['GENERATION'], 'memory')).toBe('MEMORY');
    expect(categoryOf(['GENERATION'], null)).toBe('CONVERSATION');
  });
});
