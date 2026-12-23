import { EditorGraph } from '../../src/facade/agentRules';
import { checkSpecText, readSpec, parseSpecText, renderSpec, slug, specOf } from '../../src/facade/agentSpec';
import { parseYaml } from '../../src/facade/yaml';
import fixtures from './fixtures/agentRules.json';

const codingOnly: EditorGraph = {
  name: 'Fix the build',
  category: 'CODE',
  maxIterations: 1,
  inputName: 'Task',
  entryPoint: 'NOD1',
  edges: JSON.stringify({ edges: [{ from: 'NOD1', to: 'NOD2' }, { from: 'NOD2', to: '__end__' }] }),
  nodes: [
    { nodeId: 'NOD1', nodeType: 'CODING_AGENT', name: 'Plan', config: '{"agent":"codex","workspace":"repo","input_template":"Plan: {original_query}","output_key":"plan"}' },
    { nodeId: 'NOD2', nodeType: 'CODING_AGENT', name: 'Fix it', config: '{"agent":"claude-code","workspace":"repo","input_template":"Do {plan}","max_level":"edit","time_limit_minutes":45}' },
  ],
  layout: '{"positions":{"NOD1":{"x":0,"y":0}}}',
};

describe('agent specs on this Mac', () => {
  it("writes the editor's agent as the proxy's spec: ids from the names, routes from START to END, empty helpers and instructions", () => {
    const { spec, stepIds } = specOf(codingOnly);
    expect(spec).toEqual({
      specVersion: 1,
      name: 'Fix the build',
      category: 'code',
      maxRounds: 1,
      inputName: 'Task',
      steps: [
        { id: 'plan', type: 'CODING_AGENT', name: 'Plan', config: { agent: 'codex', workspace: 'repo', input_template: 'Plan: {original_query}', output_key: 'plan' } },
        { id: 'fix_it', type: 'CODING_AGENT', name: 'Fix it', config: { agent: 'claude-code', workspace: 'repo', input_template: 'Do {plan}', max_level: 'edit', time_limit_minutes: 45 } },
      ],
      routes: [{ from: 'START', to: 'plan' }, { from: 'plan', to: 'fix_it' }, { from: 'fix_it', to: 'END' }],
      helpers: [],
      instructions: [],
    });
    expect(stepIds).toEqual({ plan: 'NOD1', fix_it: 'NOD2' });
    expect(slug('Fix it!', '-')).toBe('fix-it');
    expect(slug('2nd try', '_')).toBe('step_2nd_try');
  });

  it('round-trips a coding-only agent through YAML and JSON: export, import, export again reads the same', () => {
    const { spec } = specOf(codingOnly);
    for (const format of ['yaml', 'json'] as const) {
      const text = renderSpec(spec, format);
      const check = checkSpecText(text, format, { plan: 'NOD1', fix_it: 'NOD2' });
      expect(check.issues).toEqual([]);
      expect(check.valid).toBe(true);
      expect(check.graph).toEqual({ ...codingOnly, layout: null, category: 'CODE', edges: JSON.stringify({ edges: JSON.parse(codingOnly.edges).edges, conditional_edges: [] }) });
      expect(check.readableKeys.fix_it.map((k) => [k.key, k.sourceStepId])).toEqual([['original_query', null], ['current_date', null], ['plan', 'plan']]);
      expect(renderSpec(specOf(check.graph!).spec, format)).toBe(text);
    }
    const json = renderSpec(spec, 'json');
    expect(JSON.parse(json)).toEqual(spec);
    expect(checkSpecText(json, undefined).valid).toBe(true);
  });

  it("reads the proxy's coder spec to the same steps, and says its LLM steps need the account", () => {
    const check = checkSpecText(fixtures.coderSpec.yaml, 'yaml', {});
    const parsed = parseSpecText(fixtures.coderSpec.yaml, 'yaml');
    const read = readSpec('parsed' in parsed ? parsed.parsed : (() => { throw new Error('no parse'); })());
    expect(read.issues).toEqual([]);
    const code = read.plan!.graph.nodes.find((n) => n.nodeType === 'CODING_AGENT')!;
    expect(code.name).toBe('Code');
    expect(JSON.parse(code.config)).toEqual(fixtures.coderSpec.codeConfig);
    expect(check.valid).toBe(false);
    expect(check.issues.map((i) => [i.stepId, i.code, i.field, i.line])).toEqual([['plan', 'LOGIN_REQUIRED', 'type', 6], ['answer', 'LOGIN_REQUIRED', 'type', 23]]);
    expect(check.graph).toBeNull();
  });

  it("reports a Coding agent step's bad settings on its line, in the spec's terms", () => {
    const bad = fixtures.coderSpec.badSettings.replace.reduce((text, [from, to]) => text.replace(from, to), fixtures.coderSpec.yaml);
    const issues = checkSpecText(bad, null).issues.filter((i) => i.code !== 'LOGIN_REQUIRED');
    expect(new Set(issues.map((i) => i.code))).toEqual(new Set(fixtures.coderSpec.badSettings.codes));
    expect(issues.every((i) => i.stepId === fixtures.coderSpec.badSettings.stepId)).toBe(true);
    expect(issues.map((i) => [i.field, i.line])).toEqual([['agent', 15], ['time_limit_minutes', 20]]);
    expect(issues[0].message).toBe("Node 'code': agent is claude-code, codex or opencode, not 'aider'.");
  });

  it("reads a spec's shape as the proxy's reader does, each issue on its line", () => {
    const issuesOf = (text: string) => checkSpecText(text, null).issues.map((i) => [i.code, i.line, i.params]);
    expect(issuesOf('- 1')).toEqual([['AGENT_SPEC_NOT_MAPPING', null, null]]);
    expect(issuesOf('name: x\nsteps:\n  - id: a\n    type: CODING_AGENT\n')).toEqual([
      ['AGENT_SPEC_VERSION_MISSING', null, { version: '1' }],
      ['AGENT_SPEC_ROUTES_MISSING', null, null],
    ]);
    expect(issuesOf('specVersion: 2\nname: x\nextra: 1\nsteps: []\n')).toEqual([
      ['AGENT_SPEC_KEY_UNKNOWN', 3, { key: 'extra', keys: 'specVersion, name, category, maxRounds, inputName, steps, routes, helpers, instructions' }],
      ['AGENT_SPEC_VERSION_TOO_NEW', 1, { version: '2', supported: '1' }],
      ['AGENT_SPEC_STEPS_MISSING', 4, null],
    ]);
    const steps = [
      'specVersion: 1',
      'name: " "',
      'category: code',
      'maxRounds: many',
      'steps:',
      '  - id: END',
      '    type: CODING_AGENT',
      '  - id: a',
      '    type: NOPE',
      '    extra: 1',
      '  - id: a',
      '    type: CODING_AGENT',
      '  - type: CODING_AGENT',
      '  - 3',
      'routes:',
      '  - { from: START, to: a }',
      '  - { from: START, to: a }',
      '  - { from: b, to: a }',
      '  - { from: a, to: nope }',
      '  - { from: a, when: x }',
      '  - { from: START, route: k, routes: { x: a } }',
      '  - { from: a, type: regex, routes: { x: END } }',
      '  - 4',
    ].join('\n');
    const found = issuesOf(steps).map(([code, line]) => [code, line]);
    expect(found.slice(0, 17)).toEqual([
      ['AGENT_SPEC_NAME_MISSING', 2],
      ['AGENT_SPEC_MAX_ROUNDS_NOT_INTEGER', 4],
      ['AGENT_SPEC_STEP_ID_INVALID', 6],
      ['AGENT_SPEC_STEP_TYPE_UNKNOWN', 9],
      ['AGENT_SPEC_STEP_KEY_UNKNOWN', 10],
      ['AGENT_SPEC_STEP_ID_DUPLICATE', 11],
      ['AGENT_SPEC_STEP_ID_MISSING', 13],
      ['AGENT_SPEC_STEP_NOT_MAPPING', 14],
      ['AGENT_SPEC_START_ROUTE_TWICE', 17],
      ['AGENT_SPEC_ROUTE_FROM_UNKNOWN', 18],
      ['AGENT_SPEC_ROUTE_TARGET_UNKNOWN', 19],
      ['AGENT_SPEC_ROUTE_KEY_UNEXPECTED', 20],
      ['AGENT_SPEC_ROUTE_TARGET_MISSING', 20],
      ['AGENT_SPEC_START_ROUTE_BY_VALUE', 21],
      ['AGENT_SPEC_ROUTE_TYPE_INVALID', 22],
      ['AGENT_SPEC_ROUTE_KEY_MISSING', 22],
      ['AGENT_SPEC_ROUTE_NOT_MAPPING', 23],
    ]);
    expect(new Set(found.slice(17).map(([code]) => code))).toEqual(new Set(['AGENT_NODES_UNREACHABLE', 'CODING_AGENT_UNKNOWN_AGENT', 'CODING_AGENT_NO_WORKSPACE']));
    expect(issuesOf('specVersion: 1\nname: x\nsteps:\n  - id: a\n    type: CODING_AGENT\nroutes: []\n')).toEqual([['AGENT_SPEC_ENTRY_MISSING', 6, null]]);
    expect(issuesOf('specVersion: 1\nname: x\ncategory: code\nsteps:\n  - id: a\n    type: GENERATION\nroutes:\n  - { from: START, to: a }\n').map(([code]) => code))
      .toEqual(['AGENT_CATEGORY_CODE_NEEDS_CODING_STEP', 'LOGIN_REQUIRED']);
  });

  it('refuses text that is not a spec with the proxy\'s syntax codes', () => {
    expect(checkSpecText('{"a": ', 'json').issues[0]).toMatchObject({ code: 'AGENT_SPEC_NOT_JSON' });
    expect(checkSpecText('a: &x 1', 'yaml').issues[0]).toMatchObject({ code: 'AGENT_SPEC_ANCHORS_UNSUPPORTED', line: 1 });
    expect(checkSpecText('   ', null).issues[0]).toMatchObject({ code: 'AGENT_SPEC_EMPTY' });
    expect(checkSpecText('x'.repeat(256 * 1024 + 1), null).issues[0]).toMatchObject({ code: 'AGENT_SPEC_TOO_LARGE', params: { size: '256', max: '256' } });
    expect(parseYaml(renderSpec(specOf(codingOnly).spec, 'yaml')).root).toEqual(specOf(codingOnly).spec);
  });
});
