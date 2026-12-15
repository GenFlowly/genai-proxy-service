import { PERMISSION_LEVELS, PermissionLevel } from '../adapters/types';

export type PreferenceScope = 'project' | 'chat' | 'agent';

/** A coding preference as our app keeps it (coding-preferences preference.response.json). */
export interface CodingPreference {
  scope: PreferenceScope;
  id: string;
  level: PermissionLevel;
  setAt: string;
  /** The chat's, project's or agent's name, when our app still has it. */
  name?: string | null;
  /** The MCP servers a coding agent may use there (UA-134). */
  mcpServers?: { kind: 'connector' | 'local'; id: string }[];
}

export interface PreferenceGroup {
  scope: PreferenceScope;
  title: string;
  preferences: CodingPreference[];
}

const GROUPS: { scope: PreferenceScope; title: string }[] = [
  { scope: 'project', title: 'Projects' },
  { scope: 'chat', title: 'Chats' },
  { scope: 'agent', title: 'Agents (Try it)' },
];

/** The preferences in the reply, dropping anything that isn't one. */
export function parsePreferences(body: unknown): CodingPreference[] {
  const list = (body as { preferences?: unknown[] } | null)?.preferences;
  if (!Array.isArray(list)) return [];
  return list.filter((p): p is CodingPreference => {
    const pref = p as CodingPreference;
    return !!pref && GROUPS.some((g) => g.scope === pref.scope) && typeof pref.id === 'string'
      && PERMISSION_LEVELS.includes(pref.level) && typeof pref.setAt === 'string';
  });
}

/** Grouped by project, chat and agent, newest first in each; groups with nothing in them left out. */
export function groupPreferences(preferences: CodingPreference[]): PreferenceGroup[] {
  return GROUPS.map(({ scope, title }) => ({
    scope,
    title,
    preferences: preferences.filter((p) => p.scope === scope).sort((a, b) => Date.parse(b.setAt) - Date.parse(a.setAt)),
  })).filter((group) => group.preferences.length > 0);
}

/** What the row is called: its name, else what it is. */
export function preferenceLabel(preference: CodingPreference): string {
  if (preference.name?.trim()) return preference.name.trim();
  const kind = preference.scope === 'project' ? 'Project' : preference.scope === 'chat' ? 'Untitled chat' : 'Agent';
  return `${kind} ${preference.id.slice(0, 8)}`;
}
