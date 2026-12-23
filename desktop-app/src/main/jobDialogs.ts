import { leftOutText } from '../runner/mcp-bridge/host';
import { parseServerKey } from '../runner/mcpServers';
import { PERMISSION_LEVELS, PermissionLevel } from '../adapters/types';
import { Approval, ApprovalRequest, Remember } from '../runner/jobLoop';
import { dataPage, escapeAttribute, escapeText } from './page';

/** Where our local pages send their answers; the window catches the navigation, nothing loads. */
export const APPROVE_URL = 'https://approve.unbiase.invalid/';

export const LEVEL_LABELS: Record<PermissionLevel, { label: string; detail: string }> = {
  read: { label: 'Read only', detail: 'It reads the folder and answers. Nothing is changed.' },
  edit: { label: 'Edit files', detail: 'It reads and edits files. It runs no commands.' },
  edit_and_run: { label: 'Edit files and run commands', detail: 'It edits files and runs commands, such as tests. Commands can change files only in the folder and connect only to package registries and GitHub.' },
};

/** Under a ticked local server with secrets, at a level whose commands could read them (UA-233): the run leaves it out, and says the same (UA-571). */
export function secretsExposed(server: string): string {
  return leftOutText('LOCAL_MCP_SERVER_KEY_READABLE', { name: server });
}

const REMEMBER_LABELS: Record<Remember, string> = { chat: 'For this chat', project: 'For this project', run: 'For this run only' };

const STYLE = `:root{color-scheme:light dark;--fg:#1f2328;--muted:#656d76;--bg:#fff;--line:#d0d7de;--well:#f6f8fa;--accent:#0969da;--accent-fg:#fff;--warn:#9a6700}
@media (prefers-color-scheme:dark){:root{--fg:#e6edf3;--muted:#8d96a0;--bg:#0d1117;--line:#30363d;--well:#161b22;--accent:#2f81f7;--warn:#d29922}}
*{box-sizing:border-box}body{font:14px/1.45 -apple-system,system-ui,sans-serif;margin:0;color:var(--fg);background:var(--bg)}
main{padding:20px 24px 16px}h1{font-size:17px;margin:0 0 12px}h2{font-size:13px;margin:16px 0 6px}h3{font-size:12px;margin:14px 0 2px;color:var(--muted);font-weight:600}
section+section{margin-top:22px;padding-top:6px;border-top:1px solid var(--line)}td.actions form{display:inline-flex;gap:6px;align-items:center}select{font:inherit;padding:3px 6px;border-radius:6px;border:1px solid var(--line);background:var(--well);color:var(--fg)}
dl{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;margin:0}dt{color:var(--muted)}dd{margin:0;overflow-wrap:anywhere}
blockquote{margin:0;padding:8px 10px;background:var(--well);border:1px solid var(--line);border-radius:6px;white-space:pre-wrap;max-height:120px;overflow:auto;font-size:13px}
fieldset{border:0;margin:0;padding:0}label{display:flex;gap:8px;align-items:flex-start;padding:4px 0}label small{display:block;color:var(--muted)}
footer{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}p.note{color:var(--muted);font-size:12px;margin:6px 0 0}
progress.download{display:block;width:100%;height:6px;margin:8px 0 0;accent-color:var(--accent)}
a.button,button{font:inherit;padding:5px 14px;border-radius:6px;border:1px solid var(--line);background:var(--well);color:var(--fg);text-decoration:none;cursor:default}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}
table{width:100%;border-collapse:collapse}td{padding:8px 4px;border-top:1px solid var(--line);vertical-align:top}td.actions{white-space:nowrap;text-align:right}
td.actions a{margin-left:12px;color:var(--accent);text-decoration:none}p.empty{color:var(--muted)}
td ul{list-style:none;margin:6px 0 0;padding:0}td ul li{padding:2px 0}td ul a,td small+a{margin-left:8px;color:var(--accent);text-decoration:none}
small.exposed{display:none;color:var(--warn)}form:has(input[name=level][data-exposes]:checked) label:has(input[name=server]:checked) small.exposed{display:block}
label.field{display:block}label.field input{display:block;width:100%;margin-top:6px;font:inherit;padding:6px 8px;border-radius:6px;border:1px solid var(--line);background:var(--well);color:var(--fg)}`;

/** A local page with the app's dialog styles and a CSP that lets its forms answer only to `formAction`. */
export function page(title: string, body: string, formAction: string): string {
  const csp = `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escapeAttribute(csp)}">
<title>${escapeText(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

/** The dialog that asks how far the coding agent may go before it starts. */
export function approvalPage(request: ApprovalRequest): string {
  const facts = [
    request.agentName && ['Agent', request.agentName],
    request.stepName && ['Step', request.stepName],
    ['Coding agent', request.cli],
    ['Folder', request.folder],
  ].filter((fact): fact is string[] => !!fact);
  // A local server's secrets go into its environment, which commands at some levels can read (UA-233), so the
  // run leaves it out at those (UA-571): a line under a ticked server with secrets says so while such a level is chosen (CSS only).
  const exposes = new Set(request.serverSecretsReadableAt ?? []);
  const levels = request.levels.map((level) => `<label><input type="radio" name="level" value="${level}"${level === request.suggested ? ' checked' : ''}${exposes.has(level) ? ' data-exposes' : ''}>
<span>${escapeText(LEVEL_LABELS[level].label)}<small>${escapeText(request.levelDetails?.[level] ?? LEVEL_LABELS[level].detail)}</small></span></label>`).join('');
  const remember = request.remember.map((choice) => `<label><input type="radio" name="remember" value="${choice}"${choice === request.remember[0] ? ' checked' : ''}>
<span>${escapeText(REMEMBER_LABELS[choice])}</span></label>`).join('');
  const servers = request.servers.map((server) => `<label><input type="checkbox" name="server" value="${escapeAttribute(`${server.kind}:${server.id}`)}">
<span>${escapeText(server.name)}<small>${server.kind === 'connector' ? 'Connector' : 'On this Mac'}</small>${server.kind === 'local' && server.hasSecrets && exposes.size
    ? `<small class="exposed" data-testid="secrets-exposed">${escapeText(secretsExposed(server.name))}</small>` : ''}</span></label>`).join('');
  const title = `Run ${request.cli}?`;
  return dataPage(page(title, `<h1>${escapeText(title)}</h1>
<dl>${facts.map(([name, value]) => `<dt>${escapeText(name)}</dt><dd>${escapeText(value)}</dd>`).join('')}</dl>
<h2>Prompt</h2><blockquote>${escapeText(request.prompt)}</blockquote>
<form method="get" action="${APPROVE_URL}run">
<h2>What it may do</h2><fieldset>${levels}</fieldset>${request.note ? `<p class="note">${escapeText(request.note)}</p>` : ''}
${servers ? `<h2>MCP servers it may use</h2><fieldset>${servers}</fieldset>` : ''}
<h2>Remember this choice</h2><fieldset>${remember}</fieldset>
<footer><a class="button" href="${APPROVE_URL}cancel">Cancel</a><button class="primary" type="submit" autofocus>Run</button></footer>
</form>`, APPROVE_URL));
}

/** The answer an approval page navigated to: null for Cancel, or for anything the request didn't offer. */
export function parseApproval(rawUrl: string, request: ApprovalRequest): Approval | null {
  if (!rawUrl.startsWith(`${APPROVE_URL}run?`)) return null;
  const params = new URL(rawUrl).searchParams;
  const level = params.get('level') as PermissionLevel | null;
  const remember = params.get('remember') as Remember | null;
  if (!level || !PERMISSION_LEVELS.includes(level) || !request.levels.includes(level)) return null;
  if (!remember || !request.remember.includes(remember)) return null;
  const offered = new Set(request.servers.map((s) => `${s.kind}:${s.id}`));
  const servers = [...new Set(params.getAll('server'))].filter((key) => offered.has(key)).map(parseServerKey).filter((s) => s !== null);
  return { level, remember, servers };
}

/** Where the secret page's buttons go; the window catches them. */
export const SECRET_URL = 'https://secret.unbiase.invalid/';

/**
 * Asks for a local MCP server's secret, once: it is kept on this Mac, locked with a key in the
 * Keychain that only Unbiase Code can use. The field has no name, so submitting puts nothing in the
 * address; the app reads the field itself.
 */
export function secretPage(request: { server: string; name: string }, cancelLabel = 'Leave it out of this run'): string {
  const title = `${request.name} for ${request.server}`;
  return dataPage(page(title, `<h1>${escapeText(title)}</h1>
<p>The local MCP server <strong>${escapeText(request.server)}</strong> needs <strong>${escapeText(request.name)}</strong> to start. Unbiase Code keeps it on this Mac, locked with a key in the Keychain that only Unbiase Code can use, and gives it only to that server. It never leaves this Mac.</p>
<form method="get" action="${SECRET_URL}save">
<fieldset><label class="field">${escapeText(request.name)}<input id="secret" type="password" autocomplete="off" spellcheck="false" autofocus></label></fieldset>
<footer><a class="button" href="${SECRET_URL}cancel">${escapeText(cancelLabel)}</a><button class="primary" type="submit">Save</button></footer>
</form>`, SECRET_URL));
}

