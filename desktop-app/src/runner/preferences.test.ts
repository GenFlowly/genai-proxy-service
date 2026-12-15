import { groupPreferences, parsePreferences, preferenceLabel } from './preferences';

const pref = (scope: string, id: string, setAt: string, extra: Record<string, unknown> = {}) => ({ scope, id, level: 'edit', setAt, ...extra });

describe('coding preferences in the Preferences window', () => {
  it('groups them by project, chat and agent, newest first in each, leaving out empty groups', () => {
    const groups = groupPreferences(parsePreferences({ preferences: [
      pref('chat', 'C1', '2026-12-10T10:00:00Z'),
      pref('project', 'P1', '2026-12-11T10:00:00Z'),
      pref('chat', 'C2', '2026-12-12T10:00:00Z'),
    ] }));
    expect(groups.map((g) => [g.title, g.preferences.map((p) => p.id)])).toEqual([
      ['Projects', ['P1']],
      ['Chats', ['C2', 'C1']],
    ]);
  });

  it('keeps only what is a preference', () => {
    expect(parsePreferences({ preferences: [pref('chat', 'C1', 'x'), pref('folder', 'F', 'x'), pref('chat', 'C2', 'x', { level: 'root' }), null] })).toHaveLength(1);
    expect(parsePreferences(null)).toEqual([]);
    expect(parsePreferences({ preferences: 'none' })).toEqual([]);
  });

  it('names a row by its chat, project or agent, else by what it is', () => {
    expect(preferenceLabel(pref('chat', 'C1', 'x', { name: ' Fix the build ' }) as never)).toBe('Fix the build');
    expect(preferenceLabel(pref('chat', 'abcdef1234567', 'x', { name: null }) as never)).toBe('Untitled chat abcdef12');
    expect(preferenceLabel(pref('agent', 'GRP12345678', 'x') as never)).toBe('Agent GRP12345');
  });
});
