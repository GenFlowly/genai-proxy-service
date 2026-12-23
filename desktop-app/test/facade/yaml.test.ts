import { YamlError, parseYaml, resolveScalar, toYaml, yamlString } from '../../src/facade/yaml';

describe('the spec YAML reader', () => {
  it('reads block mappings, sequences, flow collections, quotes and block scalars to the same JSON the proxy reads', () => {
    const text = [
      '# an agent',
      'specVersion: 1',
      'name: Fix it   # trailing comment',
      'category: conversation',
      'empty:',
      'flags: { on: true, off: false, none: null, n: 12, f: 1.5, hex: 0x1f }',
      'steps:',
      '  - id: plan',
      '    type: QUERY_ANALYZER',
      '    config:',
      '      output_key: plan',
      '      input_template: "{original_query}"',
      "      note: 'it''s fine'",
      '      text: |',
      '        line one',
      '        line two',
      '      folded: >-',
      '        a b',
      '        c',
      '  - id: code',
      '    tools: [a, "b c", 3]',
      'routes:',
      '  - { from: START, to: plan }',
      '  - { from: plan, routes: { yes: code, no: END }, route: verdict }',
      '  - [1, [2, 3], { k: v }]',
    ].join('\n');
    const parsed = parseYaml(text);
    expect(parsed.root).toEqual({
      specVersion: 1,
      name: 'Fix it',
      category: 'conversation',
      empty: null,
      flags: { on: true, off: false, none: null, n: 12, f: 1.5, hex: 31 },
      steps: [
        { id: 'plan', type: 'QUERY_ANALYZER', config: { output_key: 'plan', input_template: '{original_query}', note: "it's fine", text: 'line one\nline two\n', folded: 'a b c' } },
        { id: 'code', tools: ['a', 'b c', 3] },
      ],
      routes: [{ from: 'START', to: 'plan' }, { from: 'plan', routes: { yes: 'code', no: 'END' }, route: 'verdict' }, [1, [2, 3], { k: 'v' }]],
    });
    expect(parsed.lineOf(['name'])).toBe(3);
    expect(parsed.lineOf(['steps', 1])).toBe(20);
    expect(parsed.lineOf(['steps', 0, 'config', 'output_key'])).toBe(11);
    expect(parsed.lineOf(['routes', 1, 'route'])).toBe(24);
    expect(parsed.lineOf(['nope'])).toBeNull();
  });

  it('reads JSON too, since JSON is YAML', () => {
    expect(parseYaml('{"a": [1, {"b": "c"}], "d": null}').root).toEqual({ a: [1, { b: 'c' }], d: null });
  });

  it('refuses what the proxy refuses: anchors, merge keys, a key twice, nothing at all, and text that is no YAML', () => {
    const code = (text: string) => {
      try {
        parseYaml(text);
        return null;
      } catch (e) {
        return e instanceof YamlError ? { code: e.code, line: e.line, params: e.params } : e;
      }
    };
    expect(code('a: &x 1\nb: *x')).toEqual({ code: 'AGENT_SPEC_ANCHORS_UNSUPPORTED', line: 1, params: {} });
    expect(code('a: 1\n<<: {b: 2}')).toEqual({ code: 'AGENT_SPEC_MERGE_KEYS_UNSUPPORTED', line: 2, params: {} });
    expect(code('a: 1\na: 2')).toEqual({ code: 'AGENT_SPEC_KEY_TWICE', line: 2, params: { key: 'a' } });
    expect(code('# nothing\n\n')).toEqual({ code: 'AGENT_SPEC_EMPTY', line: null, params: {} });
    expect(code('a: 1\n  - b')).toMatchObject({ code: 'AGENT_SPEC_NOT_YAML', line: 2 });
    expect(code('a: { b: 1')).toMatchObject({ code: 'AGENT_SPEC_NOT_YAML' });
    expect(code('a: "unterminated')).toMatchObject({ code: 'AGENT_SPEC_NOT_YAML', line: 1 });
  });

  it('resolves plain scalars as the core schema does: only true/false are booleans', () => {
    expect(['yes', 'no', 'on', 'off', 'Yes'].map(resolveScalar)).toEqual(['yes', 'no', 'on', 'off', 'Yes']);
    expect(['true', 'False', 'null', '~', '', '012', '-3', '2.5e3', '0o17'].map(resolveScalar)).toEqual([true, false, null, null, null, 12, -3, 2500, 15]);
  });

  it('writes block YAML that reads back as the same value, quoting what would not', () => {
    const value = {
      specVersion: 1,
      name: 'Fix it: now',
      yes: 'true',
      num: '12',
      empty: '',
      list: [],
      map: {},
      text: 'line one\nline two',
      steps: [{ id: 'plan', config: { a: 1, nested: [{ x: 'y' }, ['p', 'q']] } }, 'plain', ['in', 'list']],
      routes: [{ from: 'START', to: 'plan' }],
      hash: 'a #b',
      placeholder: '{original_query}',
    };
    const text = toYaml(value);
    expect(parseYaml(text).root).toEqual(value);
    expect(text).toContain('name: "Fix it: now"');
    expect(text).toContain('yes: "true"');
    expect(text).toContain('num: "12"');
    expect(text).toContain('list: []');
    expect(text).toContain('map: {}');
    expect(text).toContain('- from: START\n  to: plan');
    expect(text).toContain('placeholder: "{original_query}"');
    expect(yamlString('repo')).toBe('repo');
    expect(yamlString('null')).toBe('"null"');
  });
});
