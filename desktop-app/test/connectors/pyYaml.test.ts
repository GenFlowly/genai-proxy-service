import { safeLoad, YamlError } from '../../src/connectors/pyYaml';
import { fixture, golden, tagged } from './golden';

interface Case {
  input?: string;
  file?: string;
  value?: unknown;
  error?: string;
}

const cases = golden<Case[]>('yaml.json');

describe('safeLoad reads YAML as PyYAML does', () => {
  it.each(cases.map((c) => [c.file ?? JSON.stringify(c.input), c] as const))('%s', (_name, c) => {
    const text = c.file ? fixture(c.file) : c.input!;
    if (c.error === 'RecursionError') {
      expect(() => safeLoad(text)).not.toThrow();
    } else if (c.error) {
      expect(() => safeLoad(text)).toThrow(YamlError);
    } else {
      expect(tagged(safeLoad(text))).toEqual(c.value);
    }
  });
});
