import { PERMISSION_LEVELS, PermissionLevel } from '../adapters/types';
import { CodingPreference, groupPreferences, PreferenceScope, preferenceLabel } from '../runner/preferences';
import { Workspace } from '../runner/workspaces';
import { LEVEL_LABELS, page } from './jobDialogs';
import { dataPage, escapeAttribute, escapeText } from './page';

/** Where the Preferences window's links and forms send their answers; the window catches them. */
export const PREFERENCES_URL = 'https://preferences.unbiase.invalid/';

/** What the coding preferences section shows: the list, or why there isn't one. */
export type PreferencesState =
  | { kind: 'loaded'; preferences: CodingPreference[] }
  | { kind: 'signed-out' }
  | { kind: 'failed' };

function when(setAt: string): string {
  const date = new Date(setAt);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

function preferenceRow(preference: CodingPreference): string {
  const key = `scope=${encodeURIComponent(preference.scope)}&id=${encodeURIComponent(preference.id)}`;
  const options = PERMISSION_LEVELS.map((level) =>
    `<option value="${level}"${level === preference.level ? ' selected' : ''}>${escapeText(LEVEL_LABELS[level].label)}</option>`).join('');
  const set = when(preference.setAt);
  return `<tr data-scope="${escapeAttribute(preference.scope)}" data-id="${escapeAttribute(preference.id)}">
<td><strong>${escapeText(preferenceLabel(preference))}</strong>${set ? `<br><small>Set ${escapeText(set)}</small>` : ''}</td>
<td class="actions"><form method="get" action="${PREFERENCES_URL}set">
<input type="hidden" name="scope" value="${escapeAttribute(preference.scope)}"><input type="hidden" name="id" value="${escapeAttribute(preference.id)}">
<select name="level" aria-label="Level for ${escapeAttribute(preferenceLabel(preference))}">${options}</select> <button type="submit">Save</button>
</form><a href="${escapeAttribute(`${PREFERENCES_URL}clear?${key}`)}">Clear</a></td></tr>`;
}

function preferencesSection(state: PreferencesState): string {
  const intro = '<p class="empty">What a coding agent may do, saved in Unbiase AI for each project, chat or agent. A chat\'s comes before its project\'s. With none saved, the Mac app asks before a run.</p>';
  if (state.kind === 'signed-out') return `${intro}<p class="empty">Sign in to Unbiase AI in the main window to see them.</p>`;
  if (state.kind === 'failed') return `${intro}<p class="empty">Couldn't load them. <a href="${PREFERENCES_URL}reload">Try again</a></p>`;
  const groups = groupPreferences(state.preferences);
  if (!groups.length) return `${intro}<p class="empty">None saved yet.</p>`;
  return intro + groups.map((group) => `<h3>${escapeText(group.title)}</h3><table>${group.preferences.map(preferenceRow).join('')}</table>`).join('');
}

function workspacesSection(workspaces: Workspace[]): string {
  const intro = '<p class="empty">Which folder on this Mac each workspace is. These are the only settings kept on the Mac.</p>';
  if (!workspaces.length) return `${intro}<p class="empty">No folders yet. The first time a Coding agent step uses a workspace, Unbiase Code asks which folder it is.</p>`;
  const rows = workspaces.map(({ name, folder }) => {
    const query = `?name=${encodeURIComponent(name)}`;
    return `<tr><td><strong>${escapeText(name)}</strong><br><small>${escapeText(folder)}</small></td>
<td class="actions"><a href="${escapeAttribute(`${PREFERENCES_URL}change${query}`)}">Change…</a><a href="${escapeAttribute(`${PREFERENCES_URL}forget${query}`)}">Forget</a></td></tr>`;
  }).join('');
  return `${intro}<table>${rows}</table>`;
}

/** The Preferences window: the coding preferences saved in our app, and the workspaces on this Mac. */
export function preferencesPage(state: PreferencesState, workspaces: Workspace[]): string {
  return dataPage(page('Preferences', `<h1>Preferences</h1>
<section data-testid="coding-preferences"><h2>Coding preferences</h2>${preferencesSection(state)}</section>
<section data-testid="workspaces"><h2>Workspaces on this Mac</h2>${workspacesSection(workspaces)}</section>`, PREFERENCES_URL));
}

export type PreferencesAction =
  | { action: 'set'; scope: PreferenceScope; id: string; level: PermissionLevel }
  | { action: 'clear'; scope: PreferenceScope; id: string }
  | { action: 'change' | 'forget'; name: string }
  | { action: 'reload' };

/** What a link or form in the window asked for; null for anything else. */
export function parsePreferencesAction(rawUrl: string): PreferencesAction | null {
  if (!rawUrl.startsWith(PREFERENCES_URL)) return null;
  const url = new URL(rawUrl);
  const action = url.pathname.slice(1);
  const get = (key: string) => url.searchParams.get(key) ?? '';
  const scope = get('scope') as PreferenceScope;
  const scoped = ['project', 'chat', 'agent'].includes(scope) && get('id') !== '';
  if (action === 'set' && scoped && PERMISSION_LEVELS.includes(get('level') as PermissionLevel)) {
    return { action, scope, id: get('id'), level: get('level') as PermissionLevel };
  }
  if (action === 'clear' && scoped) return { action, scope, id: get('id') };
  if ((action === 'change' || action === 'forget') && get('name')) return { action, name: get('name') };
  if (action === 'reload') return { action };
  return null;
}
