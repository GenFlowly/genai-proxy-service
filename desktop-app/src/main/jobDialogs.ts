import { leftOutText } from '../runner/mcp-bridge/host';
import { parseServerKey } from '../runner/mcpServers';
import { PERMISSION_LEVELS, PermissionLevel } from '../adapters/types';
import { Approval, ApprovalRequest, PathRequest, Remember } from '../runner/jobLoop';
import type { AddressApprovalRequest } from '../runner/mcp-bridge/addressApproval';
import type { LocalServerAnswer, LocalServerApprovalRequest } from '../runner/mcp-bridge/localApproval';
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

const SAVED_FOR: Record<string, string> = { chat: 'this chat', project: 'this project', step: 'this step', agent: 'this agent' };

/** Why the run dialog asks although a level was saved (UA-689): it was saved in the account, not chosen on this Mac. */
export function savedElsewhere(saved: { level: PermissionLevel; source: string }): string {
  return `"${LEVEL_LABELS[saved.level].label}" is saved for ${SAVED_FOR[saved.source] ?? 'this run'} in your Unbiase AI account, but wasn't chosen on this Mac for this folder. Check it before it runs.`;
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
button:disabled{opacity:.45}
table{width:100%;border-collapse:collapse}td{padding:8px 4px;border-top:1px solid var(--line);vertical-align:top}td.actions{white-space:nowrap;text-align:right}
td.actions a{margin-left:12px;color:var(--accent);text-decoration:none}p.empty{color:var(--muted)}
td ul{list-style:none;margin:6px 0 0;padding:0}td ul li{padding:2px 0}td ul a,td small+a{margin-left:8px;color:var(--accent);text-decoration:none}
small.exposed{display:none;color:var(--warn)}form:has(input[name=level][data-exposes]:checked) label:has(input[name=server]:checked) small.exposed{display:block}
label.field{display:block}label.field input{display:block;width:100%;margin-top:6px;font:inherit;padding:6px 8px;border-radius:6px;border:1px solid var(--line);background:var(--well);color:var(--fg)}
pre.command{margin:0;padding:8px 10px;background:var(--well);border:1px solid var(--line);border-radius:6px;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow:auto}
p.warn{color:var(--warn);font-weight:600;margin:0 0 10px}code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace}`;

/** A local page with the app's dialog styles and a CSP that lets its forms answer only to `formAction`. */
export function page(title: string, body: string, formAction: string): string {
  const csp = `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escapeAttribute(csp)}">
<title>${escapeText(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

/** The dialog that asks how far the coding agent may go before it starts. */
/**
 * How long the run dialog's Run button stays disabled once the page has loaded, so a key press or a
 * click aimed at what was there before can't start a run. The page has no script: ElectronJobDialogs
 * enables RUN_BUTTON after this, and ignores a Run that comes sooner.
 */
export const RUN_HOLD_MS = 1000;
export const RUN_BUTTON = 'button[data-run]';

/**
 * The run dialog. Cancel has the focus, Run is disabled for RUN_HOLD_MS, and the lowest level is
 * chosen: a level saved in the account is only said (savedElsewhere), never chosen for the person.
 */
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
  const servers = request.servers.map((server) => `<label><input type="checkbox" name="server" value="${escapeAttribute(`${server.kind}:${server.id}`)}"${server.ticked ? ' checked' : ''}>
<span>${escapeText(server.name)}<small>${server.kind === 'connector' ? 'Connector' : 'On this Mac'}</small>${server.kind === 'local' && server.hasSecrets && exposes.size
    ? `<small class="exposed" data-testid="secrets-exposed">${escapeText(secretsExposed(server.name))}</small>` : ''}</span></label>`).join('');
  const title = `Run ${request.cli}?`;
  return dataPage(page(title, `<h1>${escapeText(title)}</h1>
<dl>${facts.map(([name, value]) => `<dt>${escapeText(name)}</dt><dd>${escapeText(value)}</dd>`).join('')}</dl>
${request.saved ? `<p class="warn" data-testid="saved-elsewhere">${escapeText(savedElsewhere(request.saved))}</p>` : ''}
<h2>Prompt</h2><blockquote>${escapeText(request.prompt)}</blockquote>
<form method="get" action="${APPROVE_URL}run">
<h2>What it may do</h2><fieldset>${levels}</fieldset>${request.note ? `<p class="note">${escapeText(request.note)}</p>` : ''}
${servers ? `<h2>MCP servers it may use</h2><fieldset>${servers}</fieldset>` : ''}
<h2>Remember this choice</h2><fieldset>${remember}</fieldset>
<footer><a class="button" href="${APPROVE_URL}cancel" autofocus>Cancel</a><button class="primary" type="submit" data-run disabled>Run</button></footer>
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


/** Where the local server dialog's answers go; the window catches them. */
export const LOCAL_SERVER_URL = 'https://local-server.unbiase.invalid/';

/** Characters that change how text reads without being seen: controls, zero-width marks and direction overrides. */
// eslint-disable-next-line no-control-regex -- control characters are what it finds.
const HIDDEN_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/gu;

/** An argument as a shell would read it back: plain when it is safe, else single-quoted; hidden characters spelled out. */
export function shellWord(arg: string): string {
  const shown = arg.replace(HIDDEN_CHARACTERS, (c) => `\\u{${c.codePointAt(0)!.toString(16).padStart(4, '0')}}`);
  if (shown !== '' && /^[A-Za-z0-9_/.,:=@%+-]+$/.test(shown)) return shown;
  return `'${shown.replace(/'/g, `'\\''`)}'`;
}

/** The program and its arguments as one command line, each word quoted as a shell would need it. */
export function commandLine(command: string, args: readonly string[]): string {
  return [command, ...args].map(shellWord).join(' ');
}

const PURPOSES: Record<LocalServerApprovalRequest['purpose'], string> = {
  run: 'A coding run wants to start it as an MCP server.',
  test: 'Test in Settings wants to start it.',
  agent: 'An agent wants to call one of its tools, which starts it.',
};

export function localServerTitle(request: Pick<LocalServerApprovalRequest, 'name'>): string {
  return `Allow "${request.name}" to run on this Mac?`;
}

/**
 * Asks before a local MCP server's command line runs on this Mac (UA-681): the definition comes
 * from the account, so the page shows exactly what will run, in a monospace block, every argument
 * quoted and every hidden character spelled out, and the names of the secrets it gets. Deny has
 * the focus.
 */
export function localServerPage(request: LocalServerApprovalRequest): string {
  const title = localServerTitle(request);
  const secrets = request.secretNames.length
    ? `<dt>Secrets it gets</dt><dd>${request.secretNames.map((name) => `<code>${escapeText(name)}</code>`).join(', ')}</dd>` : '';
  return dataPage(page(title, `<h1>${escapeText(title)}</h1>
${request.changed ? '<p class="warn" data-testid="command-changed">Its command line changed since you allowed it.</p>' : ''}
<p>${escapeText(PURPOSES[request.purpose])} It is defined in your Unbiase AI account. It runs as you, with access to your files and the network, so allow it only if you know this command.</p>
<h2>Command line</h2><pre class="command" data-testid="command-line">${escapeText(commandLine(request.command, request.args))}</pre>
<dl style="margin-top:10px"><dt>Server</dt><dd>${escapeText(request.name)}</dd><dt>Program</dt><dd><code>${escapeText(shellWord(request.command))}</code></dd><dt>Arguments</dt><dd>${request.args.length}</dd>${secrets}</dl>
<form method="get" action="${LOCAL_SERVER_URL}answer">
<footer><a class="button" href="${LOCAL_SERVER_URL}deny" autofocus>Deny</a><button type="submit" name="answer" value="once">Allow once</button><button type="submit" name="answer" value="always">Always allow</button></footer>
</form>`, LOCAL_SERVER_URL));
}

/** The answer of a dialog at `base` that offers Deny, Allow once and Always allow: null for anything else. */
function parseAllowAnswer(rawUrl: string, base: string): LocalServerAnswer | null {
  if (rawUrl === `${base}deny`) return 'deny';
  if (!rawUrl.startsWith(`${base}answer?`)) return null;
  const answer = new URL(rawUrl).searchParams.get('answer');
  return answer === 'once' || answer === 'always' ? answer : null;
}

/** The local server dialog's answer: null for anything it didn't offer. */
export function parseLocalServerAnswer(rawUrl: string): LocalServerAnswer | null {
  return parseAllowAnswer(rawUrl, LOCAL_SERVER_URL);
}

/** Where the connector address dialog's answers go; the window catches them. */
export const CONNECTOR_ADDRESS_URL = 'https://connector-address.unbiase.invalid/';

const ADDRESS_PURPOSES: Record<AddressApprovalRequest['purpose'], string> = {
  run: 'A coding run wants to use this connector.',
  agent: 'An agent wants to use this connector.',
  connect: 'You are adding this connector in Settings.',
};

export function connectorAddressTitle(request: Pick<AddressApprovalRequest, 'name' | 'viaProxy'>): string {
  return `Let "${request.name}" connect ${request.viaProxy ? 'through your network or proxy app' : 'to your private network'}?`;
}

/**
 * Asks before a connector reaches a server at a private address (UA-801): its address can come from
 * the account, so the page shows the exact one, in a monospace block, where it leads, and that the
 * connector's key is sent there. Where a proxy app answered for the name, it says so, and claims
 * nothing about where the server is. Deny has the focus.
 */
export function connectorAddressPage(request: AddressApprovalRequest): string {
  const title = connectorAddressTitle(request);
  const key = request.credentialRef ? " The connector's key is sent there." : '';
  const where = request.viaProxy
    ? "This Mac's network, or a proxy app on it, gives a private address for this name, so Unbiase Code can't tell where the server really is."
    : 'Its address is not on the internet but on a private network, such as your home network, your office or a VPN.';
  const when = request.viaProxy ? 'Allow it only if you know this address and use such a network or app.' : 'Allow it only if you know this server.';
  return dataPage(page(title, `<h1>${escapeText(title)}</h1>
${request.changed ? '<p class="warn" data-testid="address-changed">Its address, its key or where it leads changed since you allowed it.</p>' : ''}
<p>${escapeText(ADDRESS_PURPOSES[request.purpose])} ${where}${key} ${when}</p>
<h2>Address</h2><pre class="command" data-testid="address">${escapeText(shellWord(request.origin))}</pre>
<dl style="margin-top:10px"><dt>Connector</dt><dd>${escapeText(request.name)}</dd><dt>Leads to</dt><dd><code>${escapeText(request.addresses.join(', '))}</code></dd>${request.credentialRef ? `<dt>Key it gets</dt><dd><code>${escapeText(shellWord(request.credentialRef))}</code></dd>` : ''}</dl>
<form method="get" action="${CONNECTOR_ADDRESS_URL}answer">
<footer><a class="button" href="${CONNECTOR_ADDRESS_URL}deny" autofocus>Deny</a><button type="submit" name="answer" value="once">Allow once</button><button type="submit" name="answer" value="always">Always allow</button></footer>
</form>`, CONNECTOR_ADDRESS_URL));
}

/** The connector address dialog's answer: null for anything it didn't offer. */
export function parseConnectorAddressAnswer(rawUrl: string): LocalServerAnswer | null {
  return parseAllowAnswer(rawUrl, CONNECTOR_ADDRESS_URL);
}

/** Where the confirmation page's answers go; the window catches them. */
export const CONFIRM_URL = 'https://confirm.unbiase.invalid/';

/** A destructive call from the page, said as it will happen (UA-719): what goes, from where, and the button that does it. */
export interface ConfirmRequest {
  title: string;
  message: string;
  /** Paths, lines or names it touches, shown as they are, in a monospace block. */
  details?: string[];
  /** The button that does it, such as "Move to Trash". */
  action: string;
}

/** Details shown at most; the rest are counted. */
export const CONFIRM_DETAILS = 12;

/** The page that asks before a destructive call from the web page goes ahead; Cancel has the focus. */
export function confirmPage(request: ConfirmRequest): string {
  const details = request.details ?? [];
  const shown = details.slice(0, CONFIRM_DETAILS);
  const more = details.length - shown.length;
  const block = shown.length
    ? `<pre class="command" data-testid="confirm-details">${escapeText(shown.join('\n'))}${more > 0 ? escapeText(`\n… and ${more} more`) : ''}</pre>` : '';
  return dataPage(page(request.title, `<h1>${escapeText(request.title)}</h1>
<p data-testid="confirm-message">${escapeText(request.message)}</p>
${block}
<form method="get" action="${CONFIRM_URL}yes">
<footer><a class="button" href="${CONFIRM_URL}cancel" autofocus>Cancel</a><button class="primary" type="submit">${escapeText(request.action)}</button></footer>
</form>`, CONFIRM_URL));
}

/** Whether the confirmation page's answer was yes. */
export function parseConfirm(rawUrl: string): boolean {
  return rawUrl === `${CONFIRM_URL}yes` || rawUrl.startsWith(`${CONFIRM_URL}yes?`);
}

/** Where the path dialog's answers go; the window catches them. */
export const PATH_URL = 'https://path.unbiase.invalid/';

export function pathTitle(request: Pick<PathRequest, 'cli' | 'access'>): string {
  return `Let ${request.cli} ${request.access === 'read' ? 'read' : 'change'} a file outside the folder?`;
}

/**
 * Asks on this Mac before a coding agent reads or changes a path outside the job's folder (UA-681):
 * the exact path in a monospace block, hidden characters spelled out. A question from the run would
 * otherwise go to the cloud, whose answer must never open a path here. Deny has the focus.
 */
export function pathPage(request: PathRequest): string {
  const title = pathTitle(request);
  return dataPage(page(title, `<h1>${escapeText(title)}</h1>
<p>${escapeText(request.cli)} wants to ${request.access === 'read' ? 'read' : 'change'} this path, which is outside the folder it works in. Allow it only if the task needs it.</p>
<h2>Path</h2><pre class="command" data-testid="path">${escapeText(shellWord(request.path))}</pre>
<dl style="margin-top:10px"><dt>Tool</dt><dd>${escapeText(request.tool)}</dd><dt>Folder</dt><dd>${escapeText(request.folder)}</dd></dl>
<form method="get" action="${PATH_URL}allow">
<footer><a class="button" href="${PATH_URL}deny" autofocus>Deny</a><button type="submit">Allow</button></footer>
</form>`, PATH_URL));
}

/** The path dialog's answer: null for anything it didn't offer. */
export function parsePathAnswer(rawUrl: string): 'allow' | 'deny' | null {
  if (rawUrl === `${PATH_URL}deny`) return 'deny';
  if (rawUrl === `${PATH_URL}allow` || rawUrl.startsWith(`${PATH_URL}allow?`)) return 'allow';
  return null;
}
