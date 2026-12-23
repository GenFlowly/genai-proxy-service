import { dumps, JsonDecodeError, loads } from '../../src/connectors/pyJson';
import { golden, tagged } from './golden';

interface Case {
  input: string;
  value?: unknown;
  error?: string;
  indented?: string;
  compact?: string | null;
}

const cases = golden<Case[]>('json.json');

describe('loads and dumps match Python json', () => {
  it.each(cases.map((c) => [JSON.stringify(c.input), c] as const))('%s', (_name, c) => {
    if (c.error) {
      expect(() => loads(c.input)).toThrow(JsonDecodeError);
      return;
    }
    const value = loads(c.input);
    expect(tagged(value)).toEqual(c.value);
    expect(dumps(value, { indent: 2 })).toBe(c.indented);
    if (c.compact === null) expect(() => dumps(value, { ensureAscii: false, separators: [',', ':'], allowNan: false })).toThrow();
    else expect(dumps(value, { ensureAscii: false, separators: [',', ':'], allowNan: false })).toBe(c.compact);
  });
});
