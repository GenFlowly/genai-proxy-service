import { currentDate, pythonJson, renderTemplate, type TemplateState } from '../../../src/facade/orchestrator/template';
import fixtures from './templateFixtures.json';

describe('the coding step\'s prompt template, rendered as the retrieval server renders it (UA-453)', () => {
  const now = new Date(fixtures.now);

  it.each(fixtures.cases.map((c) => [c.name, c] as const))('%s', (_name, fixture) => {
    expect(renderTemplate(fixture.template, fixture.state as TemplateState, now)).toBe(fixture.expected);
  });

  it('spells JSON as Python does: separators with spaces, lowercase literals, unicode kept', () => {
    expect(pythonJson({ a: [1, 2.5, 'é', null, true, false], b: {} })).toBe('{"a": [1, 2.5, "é", null, true, false], "b": {}}');
    expect(pythonJson([])).toBe('[]');
  });

  it('renders the current date in UTC, not the Mac\'s zone', () => {
    expect(currentDate(new Date('2026-12-22T23:30:00-05:00'))).toBe('2026-12-23');
  });
});
