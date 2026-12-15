import { PERMISSION_LEVELS, PermissionLevel } from '../adapters/types';
import { McpServerOption, parseServerKey, serverKey, LocalServer } from '../runner/mcpServers';
import { CodingPreference, groupPreferences, PreferenceScope, preferenceLabel } from '../runner/preferences';
import { Workspace } from '../runner/workspaces';
import { LEVEL_LABELS, page } from './jobDialogs';
import { dataPage, escapeAttribute, escapeText } from './page';

/** Where the Preferences window's links and forms send their answers; the window catches them. */
export const PREFERENCES_URL = 'https://preferences.unbiase.invalid/';

/** A local MCP server in Preferences: its secrets on this Mac (set or not) and its last Test. */
export interface LocalServerState {
  server: LocalServer;
  secrets: { name: string; set: boolean }[];
  test?: { tools: string[]; reported: boolean } | { error: string };
}

/** What the coding preferences section shows: the list, or why there isn't one. */
export type PreferencesState =
  | {
    kind: 'loaded';
    preferences: CodingPreference[];
    /** The account's MCP servers a preference may allow. */
    servers?: McpServerOption[];
    locals?: LocalServerState[];
    /** The preference whose servers are being chosen. */
    choosing?: { scope: PreferenceScope; id: string };
  }
  | { kind: 'signed-out' }
  | { kind: 'failed' };

function when(setAt: string): string {
  const date = new Date(setAt);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

function serverNames(preference: CodingPreference, servers: McpServerOption[]): string {
  const names = (preference.mcpServers ?? [])
    .map((ref) => servers.find((s) => serverKey(s) === serverKey(ref))?.name)
    .filter((name): name is string => !!name);
  return names.length ? `MCP servers: ${names.join(', ')}` : 'No MCP servers';
}

function preferenceRow(preference: CodingPreference, servers: McpServerOption[]): string {
  const key = `scope=${encodeURIComponent(preference.scope)}&id=${encodeURIComponent(preference.id)}`;
  const options = PERMISSION_LEVELS.map((level) =>
    `<option value="${level}"${level === preference.level ? ' selected' : ''}>${escapeText(LEVEL_LABELS[level].label)}</option>`).join('');
  const set = when(preference.setAt);
  return `<tr data-scope="${escapeAttribute(preference.scope)}" data-id="${escapeAttribute(preference.id)}">
<td><strong>${escapeText(preferenceLabel(preference))}</strong>${set ? `<br><small>Set ${escapeText(set)}</small>` : ''}
<br><small data-testid="servers">${escapeText(serverNames(preference, servers))}</small> <a href="${escapeAttribute(`${PREFERENCES_URL}servers?${key}`)}">Servers…</a></td>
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
  const servers = state.servers ?? [];
  return intro + groups.map((group) =>
    `<h3>${escapeText(group.title)}</h3><table>${group.preferences.map((p) => preferenceRow(p, servers)).join('')}</table>`).join('');
}

/** Choosing a preference's MCP servers: every server of the account, the allowed ones ticked. */
function serversChooser(preference: CodingPreference, servers: McpServerOption[]): string {
  const allowed = new Set((preference.mcpServers ?? []).map(serverKey));
  const boxes = servers.map((server) => `<label><input type="checkbox" name="server" value="${escapeAttribute(serverKey(server))}"${allowed.has(serverKey(server)) ? ' checked' : ''}>
<span>${escapeText(server.name)}<small>${server.kind === 'connector' ? 'Connector' : 'On this Mac'}</small></span></label>`).join('');
  return `<section data-testid="servers-chooser"><h2>MCP servers for ${escapeText(preferenceLabel(preference))}</h2>
<p class="empty">What a coding agent may use there. Connectors and local servers are added in Unbiase AI, under Settings → Connectors.</p>
<form method="get" action="${PREFERENCES_URL}save-servers">
<input type="hidden" name="scope" value="${escapeAttribute(preference.scope)}"><input type="hidden" name="id" value="${escapeAttribute(preference.id)}">
<input type="hidden" name="level" value="${escapeAttribute(preference.level)}">
${boxes ? `<fieldset>${boxes}</fieldset>` : '<p class="empty">This account has no MCP servers yet.</p>'}
<footer><a class="button" href="${PREFERENCES_URL}reload">Cancel</a><button class="primary" type="submit">Save</button></footer>
</form></section>`;
}

function localServersSection(locals: LocalServerState[]): string {
  const intro = '<p class="empty">MCP servers that run on this Mac. Their secrets stay on this Mac, locked with a key in the Keychain that only Unbiase Code can use; Unbiase AI keeps only their names.</p>';
  if (!locals.length) return `${intro}<p class="empty">None yet. Add one in Unbiase AI, under Settings → Connectors.</p>`;
  const rows = locals.map(({ server, secrets, test }) => {
    const q = (extra = '') => `${PREFERENCES_URL}%s?server=${encodeURIComponent(server.id)}${extra}`;
    const secretRows = secrets.map(({ name, set }) => {
      const n = `&name=${encodeURIComponent(name)}`;
      return `<li data-secret="${escapeAttribute(name)}">${escapeText(name)}: ${set ? 'set' : '<strong>not set</strong>'}
<a href="${escapeAttribute(q(n).replace('%s', 'secret'))}">${set ? 'Change…' : 'Set…'}</a>${set ? ` <a href="${escapeAttribute(q(n).replace('%s', 'forget-secret'))}">Remove</a>` : ''}</li>`;
    }).join('');
    const result = !test ? ''
      : 'error' in test ? `<p class="empty" data-testid="test-result">Test failed. ${escapeText(test.error)}</p>`
        : `<p class="empty" data-testid="test-result">Test passed: ${test.tools.length} tools (${escapeText(test.tools.join(', '))})${test.reported ? ', shown in Settings → Connectors' : ''}.</p>`;
    return `<tr data-server="${escapeAttribute(server.id)}"><td><strong>${escapeText(server.name)}</strong><br><small>${escapeText([server.command, ...server.args].join(' '))}</small>
${secretRows ? `<ul>${secretRows}</ul>` : ''}${result}</td>
<td class="actions"><a href="${escapeAttribute(q().replace('%s', 'test'))}">Test</a></td></tr>`;
  }).join('');
  return `${intro}<table>${rows}</table>`;
}

function workspacesSection(workspaces: Workspace[]): string {
  const intro = '<p class="empty">Which folder on this Mac each workspace is. Kept on this Mac only.</p>';
  if (!workspaces.length) return `${intro}<p class="empty">No folders yet. The first time a Coding agent step uses a workspace, Unbiase Code asks which folder it is.</p>`;
  const rows = workspaces.map(({ name, folder }) => {
    const query = `?name=${encodeURIComponent(name)}`;
    return `<tr><td><strong>${escapeText(name)}</strong><br><small>${escapeText(folder)}</small></td>
<td class="actions"><a href="${escapeAttribute(`${PREFERENCES_URL}change${query}`)}">Change…</a><a href="${escapeAttribute(`${PREFERENCES_URL}forget${query}`)}">Forget</a></td></tr>`;
  }).join('');
  return `${intro}<table>${rows}</table>`;
}

/**
 * The Preferences window: the coding preferences saved in our app with their MCP servers, the
 * local MCP servers and their secrets on this Mac, and the workspaces on this Mac.
 */
export function preferencesPage(state: PreferencesState, workspaces: Workspace[]): string {
  const choosing = state.kind === 'loaded' && state.choosing
    ? state.preferences.find((p) => p.scope === state.choosing!.scope && p.id === state.choosing!.id)
    : undefined;
  if (state.kind === 'loaded' && choosing) {
    return dataPage(page('Preferences', `<h1>Preferences</h1>${serversChooser(choosing, state.servers ?? [])}`, PREFERENCES_URL));
  }
  const locals = state.kind === 'loaded' ? state.locals ?? [] : [];
  return dataPage(page('Preferences', `<h1>Preferences</h1>
<section data-testid="coding-preferences"><h2>Coding preferences</h2>${preferencesSection(state)}</section>
${state.kind === 'loaded' ? `<section data-testid="local-servers"><h2>Local MCP servers</h2>${localServersSection(locals)}</section>` : ''}
<section data-testid="workspaces"><h2>Workspaces on this Mac</h2>${workspacesSection(workspaces)}</section>`, PREFERENCES_URL));
}

export type PreferencesAction =
  | { action: 'set'; scope: PreferenceScope; id: string; level: PermissionLevel }
  | { action: 'clear'; scope: PreferenceScope; id: string }
  | { action: 'change' | 'forget'; name: string }
  | { action: 'servers'; scope: PreferenceScope; id: string }
  | { action: 'save-servers'; scope: PreferenceScope; id: string; level: PermissionLevel; servers: { kind: 'connector' | 'local'; id: string }[] }
  | { action: 'secret' | 'forget-secret'; server: string; name: string }
  | { action: 'test'; server: string }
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
  if (action === 'servers' && scoped) return { action, scope, id: get('id') };
  if (action === 'save-servers' && scoped && PERMISSION_LEVELS.includes(get('level') as PermissionLevel)) {
    const servers = [...new Set(url.searchParams.getAll('server'))].map(parseServerKey).filter((s) => s !== null);
    return { action, scope, id: get('id'), level: get('level') as PermissionLevel, servers };
  }
  if ((action === 'secret' || action === 'forget-secret') && get('server') && get('name')) return { action, server: get('server'), name: get('name') };
  if (action === 'test' && get('server')) return { action, server: get('server') };
  if (action === 'reload') return { action };
  return null;
}
