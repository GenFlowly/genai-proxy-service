import { leftOutText } from '../runner/mcp-bridge/host';
import { parseServerKey } from '../runner/mcpServers';
import { PERMISSION_LEVELS, PermissionLevel } from '../adapters/types';
import { Approval, ApprovalRequest, PathRequest, Remember } from '../runner/jobLoop';
import type { AddressApprovalRequest } from '../runner/mcp-bridge/addressApproval';
import type { LocalServerAnswer, LocalServerApprovalRequest } from '../runner/mcp-bridge/localApproval';
import type { AskedBy } from '../runner/mcp-bridge/questions';
import { dataPage, escapeAttribute, escapeText, nameHtml, sentence, shownName, spelled, spelledProse, textHtml } from './page';

/** Where our local pages send their answers; the window catches the navigation, nothing loads. */
export const APPROVE_URL = 'https://approve.unbiase.invalid/';

export const LEVEL_LABELS: Record<PermissionLevel, { label: string; detail: string }> = {
  read: { label: 'Read only', detail: 'It reads the folder and answers. Nothing is changed.' },
  edit: { label: 'Edit files', detail: 'It reads and edits files. It runs no commands.' },
  edit_and_run: { label: 'Edit files and run commands', detail: 'It edits files and runs commands, such as tests. Commands can change files only in the folder and connect only to package registries and GitHub.' },
};

/** Under a ticked local server with secrets, at a level whose commands could read them (UA-233): the run leaves it out, and says the same (UA-571). */
export function secretsExposed(server: string): string {
  return leftOutText('LOCAL_MCP_SERVER_KEY_READABLE', { name: shownName(server) });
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
blockquote{margin:0;padding:8px 10px;background:var(--well);border:1px solid var(--line);border-radius:6px;white-space:pre-wrap;overflow:hidden;font-size:13px}
fieldset{border:0;margin:0;padding:0}label{display:flex;gap:8px;align-items:flex-start;padding:4px 0}label small{display:block;color:var(--muted)}
footer{display:flex;justify-content:flex-end;gap:8px;margin-top:18px}p.note{color:var(--muted);font-size:12px;margin:6px 0 0}
progress.download{display:block;width:100%;height:6px;margin:8px 0 0;accent-color:var(--accent)}
a.button,button{font:inherit;padding:5px 14px;border-radius:6px;border:1px solid var(--line);background:var(--well);color:var(--fg);text-decoration:none;cursor:default}
button.primary{background:var(--accent);border-color:var(--accent);color:var(--accent-fg)}
button:disabled,form:has(input:invalid) button[type=submit]{opacity:.45}
table{width:100%;border-collapse:collapse}td{padding:8px 4px;border-top:1px solid var(--line);vertical-align:top}td.actions{white-space:nowrap;text-align:right}
td.actions a{margin-left:12px;color:var(--accent);text-decoration:none}p.empty{color:var(--muted)}
td ul{list-style:none;margin:6px 0 0;padding:0}td ul li{padding:2px 0}td ul a,td small+a{margin-left:8px;color:var(--accent);text-decoration:none}
small.exposed{display:none;color:var(--warn)}form:has(input[name=level][data-exposes]:checked) label:has(input[name=server]:checked) small.exposed{display:block}
label.field{display:block}label.field input{display:block;width:100%;margin-top:6px;font:inherit;padding:6px 8px;border-radius:6px;border:1px solid var(--line);background:var(--well);color:var(--fg)}
pre.command{margin:0;padding:8px 10px;background:var(--well);border:1px solid var(--line);border-radius:6px;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
p.warn{color:var(--warn);font-weight:600;margin:0 0 10px}code{font:12px ui-monospace,SFMono-Regular,Menlo,monospace}
bdi.name{display:inline-block;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;vertical-align:bottom}
.ask{display:flex;flex-direction:column;height:calc(100vh - 36px);overflow-wrap:anywhere}.ask>*{flex:none;min-width:0}.ask h2{margin-top:14px}.ask p{margin:0}.ask p.warn{margin:0 0 10px}.ask p.note{margin-top:6px}.ask dl{grid-template-columns:auto minmax(0,1fr)}.ask *+dl,.ask dl+p,.ask p+pre{margin-top:10px}
.ask .read{flex:0 1 auto;min-height:0;overflow:auto}.ask .read:focus-visible{outline:2px solid var(--accent);outline-offset:-2px}.ask .value{margin-top:12px}.ask .line{display:flex;flex-wrap:wrap;column-gap:18px}.ask .line label{padding:2px 0}.ask label>span,.ask fieldset{min-width:0}.ask .server small:not(.exposed){display:inline;margin-left:6px}
pre.exact{direction:ltr;unicode-bidi:bidi-override}
p.rest,.ask p.rest{color:var(--warn);font-size:12px;margin:6px 0 0}p.rest[hidden]{display:none}`;

/** The size of each dialog's page: everything it asks about and its buttons fit in it, whatever it is given (test/main/dialogRender.test.ts). */
export const DIALOG_SIZES = {
  run: { width: 680, height: 700 },
  secret: { width: 480, height: 400 },
  path: { width: 540, height: 420 },
  confirm: { width: 520, height: 420 },
  localServer: { width: 560, height: 500 },
  connectorAddress: { width: 560, height: 500 },
} as const;

/**
 * What a dialog asks about: the one part of its page that scrolls when it is longer than the room
 * there is, with a line under it that says how much is not shown. The buttons marked `data-hold`
 * stay disabled until its end was seen as it is now (READ_SCRIPT) and HOLD_MS passed. Nothing in it
 * scrolls on its own, so nothing of it can stay unseen. What is allowed to the letter is `.exact`: its
 * characters stand in the order they are in, right-to-left ones too.
 */
function mustRead(html: string, then: string): string {
  return `<div class="read" tabindex="0">${html}</div><p class="rest" role="status" data-rest="${escapeAttribute(then)}" hidden></p>`;
}

/**
 * How long a button that allows something stays disabled once its dialog is in front and painted,
 * and again each time it comes back to the front, so a press aimed at what was there before allows
 * nothing.
 */
export const HOLD_MS = 1000;

/** The buttons that allow something: they wait until what they are for was read, and for HOLD_MS. */
export const HELD_BUTTONS = 'button[data-hold]';

/**
 * Lets the app hold and release the buttons that allow something (HOLD_SCRIPT, RELEASE_SCRIPT), and
 * the page itself while something is unread (READ_SCRIPT). It drops a press of one that began while
 * they were held, or in another window: a second click, a key still down. A press with no beginning
 * at all is an assistive app's, and counts once they are free.
 */
export const GUARD_SCRIPT = `(() => {
  const buttons = ${JSON.stringify(HELD_BUTTONS)};
  let held = true;
  let unread = true;
  let free = false;
  let begunFree = null;
  const settle = () => {
    free = !held && !unread;
    for (const button of document.querySelectorAll(buttons)) button.disabled = !free;
  };
  const begin = () => { begunFree = free; };
  const end = () => { setTimeout(() => { begunFree = null; }); };
  addEventListener('pointerdown', begin, true);
  addEventListener('keydown', (event) => { if (!event.repeat) begin(); else if (begunFree === null) begunFree = false; }, true);
  for (const type of ['pointerup', 'pointercancel', 'keyup']) addEventListener(type, end, true);
  addEventListener('click', (event) => {
    if (!event.target.closest(buttons) || (free && begunFree !== false)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);
  globalThis.holdButtons = (hold) => { held = hold; settle(); };
  globalThis.unreadButtons = (is) => { unread = is; settle(); };
})()`;

/**
 * Watches whether every `.read` part of the page was seen to its end, and looks again whenever its
 * size or what is in it changes: the window, the zoom, a line that a choice brings up. What is wider
 * than its box was not seen, wherever the part was scrolled to. The line under each part says what is
 * left. After GUARD_SCRIPT.
 */
export const READ_SCRIPT = `(() => {
  const parts = [...document.querySelectorAll('.read')];
  const unread = new Set(parts);
  const tooWide = new Set();
  let told = null;
  let hear = null;
  const rest = (part) => part.scrollHeight - part.clientHeight - part.scrollTop;
  const cut = (part) => [part, ...part.querySelectorAll('*')].some((e) => !e.matches('bdi.name, input') && e.scrollWidth > e.clientWidth + 1 && getComputedStyle(e).display !== 'inline');
  const tell = () => {
    const all = !unread.size;
    unreadButtons(!all);
    if (!hear || all === told) return;
    told = all;
    hear(all);
    hear = null;
  };
  const look = (part) => {
    if (rest(part) < 2 && !tooWide.has(part)) unread.delete(part);
    const line = part.nextElementSibling;
    if (unread.has(part)) line.hidden = false;
    const lines = Math.ceil(rest(part) / parseFloat(getComputedStyle(part).lineHeight));
    line.textContent = tooWide.has(part) ? 'Some of it is too wide for this window, so it can\\'t be allowed here.'
      : unread.has(part) ? lines + (lines === 1 ? ' more line. ' : ' more lines. ') + line.dataset.rest : 'That is all of it.';
    tell();
  };
  const again = (part) => {
    unread.add(part);
    if (cut(part)) tooWide.add(part);
    else tooWide.delete(part);
    look(part);
  };
  globalThis.readChange = () => new Promise((resolve) => { hear = resolve; tell(); });
  for (const part of parts) {
    part.addEventListener('scroll', () => look(part));
    const sizes = new ResizeObserver(() => again(part));
    for (const e of [part, ...part.children]) sizes.observe(e);
    again(part);
  }
  addEventListener('resize', () => parts.forEach(again));
  tell();
})()`;
/** Resolves with whether all of it was read, once that is no longer what the last one said. */
export const READ_CHANGE_SCRIPT = 'readChange()';
export const HOLD_SCRIPT = 'holdButtons(true)';
export const RELEASE_SCRIPT = 'holdButtons(false)';

/** Resolves once the page was painted. */
export const PAINTED_SCRIPT = 'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))';

/** The rows that say whose question it is, so that several in a row don't look like one that came back; '' when the app doesn't know. `cli` for the run dialog's own row. */
function askedBy(by: AskedBy | undefined, cli?: string): string {
  const rows = [
    by?.agentName && ['Agent', nameHtml(by.agentName)],
    by?.stepName && ['Step', nameHtml(by.stepName)],
    cli && ['Coding agent', escapeText(cli)],
    by?.folder && ['Folder', textHtml(spelled(by.folder))],
  ].filter((row): row is string[] => !!row);
  return rows.length ? `<dl data-testid="asked-by">${rows.map(([name, value]) => `<dt>${name}</dt><dd>${value}</dd>`).join('')}</dl>` : '';
}

/** A local page with the app's dialog styles and a CSP that lets its forms answer only to `formAction`. */
export function page(title: string, body: string, formAction: string): string {
  const csp = `default-src 'none'; style-src 'unsafe-inline'; form-action ${formAction}`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${escapeAttribute(csp)}">
<title>${escapeText(title)}</title><style>${STYLE}</style></head><body><main>${body}</main></body></html>`;
}

/**
 * The dialog that asks how far the coding agent may go before it starts, with the whole prompt and
 * the instruction picked for it. Cancel has the focus, and the lowest level is chosen: a level saved
 * in the account is only said (savedElsewhere), never chosen for the person.
 */
export function approvalPage(request: ApprovalRequest): string {
  // A local server's secrets go into its environment, which commands at some levels can read (UA-233), so the
  // run leaves it out at those (UA-571): a line under a ticked server with secrets says so while such a level is chosen (CSS only).
  const exposes = new Set(request.serverSecretsReadableAt ?? []);
  const levels = request.levels.map((level) => `<label><input type="radio" name="level" value="${level}"${level === request.suggested ? ' checked' : ''}${exposes.has(level) ? ' data-exposes' : ''}>
<span>${escapeText(LEVEL_LABELS[level].label)}<small>${escapeText(request.levelDetails?.[level] ?? LEVEL_LABELS[level].detail)}</small></span></label>`).join('');
  const remember = request.remember.map((choice) => `<label><input type="radio" name="remember" value="${choice}"${choice === request.remember[0] ? ' checked' : ''}>
<span>${escapeText(REMEMBER_LABELS[choice])}</span></label>`).join('');
  const servers = request.servers.map((server) => `<label><input type="checkbox" name="server" value="${escapeAttribute(`${server.kind}:${server.id}`)}"${server.ticked ? ' checked' : ''}>
<span>${nameHtml(server.name)}<small>${server.kind === 'connector' ? 'Connector' : 'On this Mac'}</small>${server.kind === 'local' && server.hasSecrets && exposes.size
    ? `<small class="exposed" data-testid="secrets-exposed">${escapeText(secretsExposed(server.name))}</small>` : ''}</span></label>`).join('');
  const title = `Run ${request.cli}?`;
  return dataPage(page(title, `<form class="ask" method="get" action="${APPROVE_URL}run">
<h1>${escapeText(title)}</h1>
${mustRead(`${request.saved ? `<p class="warn" data-testid="saved-elsewhere">${escapeText(savedElsewhere(request.saved))}</p>` : ''}
${askedBy(request, request.cli)}
<h2>Prompt</h2><blockquote dir="auto" data-testid="prompt">${textHtml(spelledProse(request.prompt))}</blockquote>
${request.instruction ? `<h2>Instruction it gets with the prompt</h2>${request.instruction.name ? `<p>${nameHtml(request.instruction.name)}</p>` : ''}<blockquote dir="auto" data-testid="instruction">${textHtml(spelledProse(request.instruction.text))}</blockquote>` : ''}
<h2>What it may do</h2><fieldset>${levels}</fieldset>${request.note ? `<p class="note">${escapeText(request.note)}</p>` : ''}
${servers ? `<h2>MCP servers it may use</h2><fieldset class="server">${servers}</fieldset>` : ''}
<h2>Remember this choice</h2><fieldset class="line">${remember}</fieldset>`, 'Scroll to the end to run it.')}
<footer><a class="button" href="${APPROVE_URL}cancel" autofocus>Cancel</a><button class="primary" type="submit" data-hold disabled>Run</button></footer>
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
export const SECRET_TITLE = 'A local MCP server needs a secret';

/**
 * Asks for a local MCP server's secret, once: it is kept on this Mac, locked with a key in the
 * Keychain that only Unbiase Code can use. The field has no name, so submitting puts nothing in the
 * address; the app reads the field itself. It stands under what is read, not in it: it has the
 * focus, which would scroll that part past its beginning.
 */
export function secretPage(request: { server: string; name: string; by?: AskedBy }, cancelLabel = 'Leave it out of this run'): string {
  return dataPage(page(SECRET_TITLE, `<form class="ask" method="get" action="${SECRET_URL}save">
<h1>${escapeText(SECRET_TITLE)}</h1>
${mustRead(`${askedBy(request.by)}
<p>The local MCP server <strong>${nameHtml(request.server)}</strong> needs <strong>${nameHtml(request.name)}</strong> to start. Unbiase Code keeps it on this Mac, locked with a key in the Keychain that only Unbiase Code can use, and gives it only to that server. It never leaves this Mac.</p>`, 'Scroll to the end to save it.')}
<fieldset class="value"><label class="field">Its value<input id="secret" type="password" autocomplete="off" spellcheck="false" autofocus></label></fieldset>
<footer><a class="button" href="${SECRET_URL}cancel">${escapeText(cancelLabel)}</a><button class="primary" type="submit" data-hold disabled>Save</button></footer>
</form>`, SECRET_URL));
}

/** Where the local server dialog's answers go; the window catches them. */
export const LOCAL_SERVER_URL = 'https://local-server.unbiase.invalid/';

/** An argument as a shell would read it back: plain when it is safe, else single-quoted; hidden characters spelled out. */
export function shellWord(arg: string): string {
  const shown = spelled(arg);
  if (shown !== '' && /^[A-Za-z0-9_/.,:=@%+-]+$/.test(shown)) return shown;
  return `'${shown.replace(/'/g, `'\\''`)}'`;
}

/** The program and its arguments as one command line, each word quoted as a shell would need it. */
export function commandLine(command: string, args: readonly string[]): string {
  return [command, ...args].map(shellWord).join(' ');
}

/** Deny, with the focus, and the two ways to allow, which wait until what they allow was read. */
function allowFooter(base: string): string {
  return `<footer><a class="button" href="${base}deny" autofocus>Deny</a><button type="submit" name="answer" value="once" data-hold disabled>Allow once</button><button type="submit" name="answer" value="always" data-hold disabled>Always allow</button></footer>`;
}

const PURPOSES: Record<LocalServerApprovalRequest['purpose'], string> = {
  run: 'A coding run wants to start it as an MCP server.',
  test: 'Test in Settings wants to start it.',
  agent: 'An agent wants to call one of its tools, which starts it.',
};

/** The dialog's title names no server: the name comes from the account, and stands in the page once, as a name. */
export const LOCAL_SERVER_TITLE = 'Allow this local MCP server to run on this Mac?';

/**
 * Asks before a local MCP server's command line runs on this Mac (UA-681): the definition comes
 * from the account, so the page shows exactly what will run, in a monospace block, every argument
 * quoted and every hidden character spelled out, and the names of the secrets it gets. Deny has the
 * focus.
 */
export function localServerPage(request: LocalServerApprovalRequest): string {
  const secrets = request.secretNames.length
    ? `<dt>Secrets it gets</dt><dd>${request.secretNames.length > 1 ? `${request.secretNames.length}: ` : ''}${request.secretNames.map((name) => `<code>${nameHtml(name)}</code>`).join(', ')}</dd>` : '';
  return dataPage(page(LOCAL_SERVER_TITLE, `<form class="ask" method="get" action="${LOCAL_SERVER_URL}answer">
<h1>${escapeText(LOCAL_SERVER_TITLE)}</h1>
${mustRead(`${request.changed ? '<p class="warn" data-testid="command-changed">Its command line changed since you allowed it.</p>' : ''}
${askedBy(request.by)}
<p>${escapeText(PURPOSES[request.purpose])} It is defined in your Unbiase AI account. It runs as you, with access to your files and the network, so allow it only if you know this command.</p>
<h2>Command line</h2><pre class="command exact" data-testid="command-line">${textHtml(commandLine(request.command, request.args))}</pre>
<dl><dt>Server</dt><dd>${nameHtml(request.name)}</dd><dt>Arguments</dt><dd>${request.args.length}</dd>${secrets}</dl>`, 'Scroll to the end to allow it.')}
${allowFooter(LOCAL_SERVER_URL)}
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

/** The addresses of a name, or of a key, shown at most; the rest are counted. */
const SHOWN_ADDRESSES = 4;

function someOf(addresses: readonly string[]): string {
  const more = addresses.length - SHOWN_ADDRESSES;
  return `${addresses.slice(0, SHOWN_ADDRESSES).join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

const ADDRESS_PURPOSES: Record<AddressApprovalRequest['purpose'], string> = {
  run: 'A coding run wants to use this connector.',
  agent: 'An agent wants to use this connector.',
  connect: 'You are adding this connector in Settings.',
};

/** The dialog's title: like the local server's, without the connector's name. */
export function connectorAddressTitle(request: Pick<AddressApprovalRequest, 'isPublic' | 'viaProxy'>): string {
  if (request.isPublic) return "Send this connector's key to this address?";
  return `Let this connector connect ${request.viaProxy ? 'through your network or proxy app' : 'to your private network'}?`;
}

/**
 * Asks before a connector reaches a server at a private address (UA-801): its address can come from
 * the account, so the page shows the exact one, in a monospace block, where it leads, and that the
 * connector's key is sent there. Where a proxy app answered for the name, it says so, and claims
 * nothing about where the server is. Of a server on the internet it asks about the key alone, by its
 * name, before the key first goes to that address (UA-663). A connector can name a key the person
 * gave to another server, so both say where that key goes already, and that "Always allow" also
 * saves it to the account where that follows. Deny has the focus.
 */
export function connectorAddressPage(request: AddressApprovalRequest): string {
  const title = connectorAddressTitle(request);
  const goesUp = request.keyGoesUp ? '<p data-testid="key-goes-up">Always allow also saves this key to your account, encrypted.</p>' : '';
  const goesTo = request.keyGoesTo?.length ? `<dt>Its addresses so far</dt><dd data-testid="key-goes-to"><code>${escapeText(someOf(request.keyGoesTo))}</code></dd>` : '';
  if (request.isPublic) {
    return dataPage(page(title, `<form class="ask" method="get" action="${CONNECTOR_ADDRESS_URL}answer">
<h1>${escapeText(title)}</h1>
${mustRead(`${askedBy(request.by)}
<p>${escapeText(ADDRESS_PURPOSES[request.purpose])} The key wasn't allowed to go to this address on this Mac yet. Whoever runs the server there can read it, so allow it only if you know this address.</p>
${goesUp}
<h2>Address</h2><pre class="command exact" data-testid="address">${textHtml(shellWord(request.origin))}</pre>
<dl><dt>Key it gets</dt><dd><code>${nameHtml(request.credentialRef)}</code></dd>${goesTo}<dt>Connector</dt><dd>${nameHtml(request.name)}</dd></dl>`, 'Scroll to the end to allow it.')}
${allowFooter(CONNECTOR_ADDRESS_URL)}
</form>`, CONNECTOR_ADDRESS_URL));
  }
  const key = request.credentialRef ? " The connector's key is sent there." : '';
  const where = request.viaProxy
    ? `${request.internalName ? 'This name belongs to a private network, such as your home network, your office or a VPN. ' : ''}This Mac's network, or a proxy app on it, gives a private address for ${request.internalName ? 'it' : 'this name'}, so Unbiase Code can't tell where the server really is.`
    : 'Its address is not on the internet but on a private network, such as your home network, your office or a VPN.';
  const when = request.viaProxy ? 'Allow it only if you know this address and use such a network or app.' : 'Allow it only if you know this server.';
  return dataPage(page(title, `<form class="ask" method="get" action="${CONNECTOR_ADDRESS_URL}answer">
<h1>${escapeText(title)}</h1>
${mustRead(`${request.changed ? '<p class="warn" data-testid="address-changed">Its address, its key or where it leads changed since you allowed it.</p>' : ''}
${askedBy(request.by)}
<p>${escapeText(ADDRESS_PURPOSES[request.purpose])} ${where}${key} ${when}</p>
${goesUp}
<h2>Address</h2><pre class="command exact" data-testid="address">${textHtml(shellWord(request.origin))}</pre>
<dl><dt>Connector</dt><dd>${nameHtml(request.name)}</dd><dt>Leads to</dt><dd><code>${escapeText(someOf(request.addresses))}</code></dd>${request.credentialRef ? `<dt>Key it gets</dt><dd><code>${nameHtml(request.credentialRef)}</code></dd>` : ''}${goesTo}</dl>`, 'Scroll to the end to allow it.')}
${allowFooter(CONNECTOR_ADDRESS_URL)}
</form>`, CONNECTOR_ADDRESS_URL));
}

/** The connector address dialog's answer: null for anything it didn't offer. */
export function parseConnectorAddressAnswer(rawUrl: string): LocalServerAnswer | null {
  return parseAllowAnswer(rawUrl, CONNECTOR_ADDRESS_URL);
}

/** Where the confirmation page's answers go; the window catches them. */
export const CONFIRM_URL = 'https://confirm.unbiase.invalid/';

/** A destructive call from the page, said as it will happen (UA-719): what goes, from where, and the button that does it. A name from the account goes into `title` and `message` as page.ts `named`. */
export interface ConfirmRequest {
  title: string;
  message: string;
  /** Paths, lines or names it touches, shown as they are, in a monospace block. */
  details?: string[];
  /** The button that does it, such as "Move to Trash". */
  action: string;
  /** What exists nowhere else and goes too: the warning, and the box to tick for it before the button works. */
  loss?: { warning: string; choice: string };
}

/** Details shown at most; the rest are counted. */
export const CONFIRM_DETAILS = 12;

/** The page that asks before a destructive call from the web page goes ahead; Cancel has the focus, and a loss has its own box, unticked. */
export function confirmPage(request: ConfirmRequest): string {
  const details = request.details ?? [];
  const shown = details.slice(0, CONFIRM_DETAILS);
  const more = details.length - shown.length;
  const block = shown.length
    ? `<pre class="command" data-testid="confirm-details">${textHtml(shown.map(spelled).join('\n'))}${more > 0 ? escapeText(`\n… and ${more} more`) : ''}</pre>` : '';
  return dataPage(page(request.title, `<form class="ask" method="get" action="${CONFIRM_URL}yes">
<h1>${sentence(request.title)}</h1>
${mustRead(`${request.loss ? `<p class="warn" data-testid="confirm-loss">${sentence(request.loss.warning)}</p>` : ''}<p data-testid="confirm-message">${sentence(request.message)}</p>
${block}`, 'Scroll to the end to go on.')}
${request.loss ? `<fieldset class="value"><label><input type="checkbox" name="loss" value="yes" required><span>${sentence(request.loss.choice)}</span></label></fieldset>` : ''}
<footer><a class="button" href="${CONFIRM_URL}cancel" autofocus>Cancel</a><button${request.loss ? '' : ' class="primary"'} type="submit" data-hold disabled>${escapeText(request.action)}</button></footer>
</form>`, CONFIRM_URL));
}

/** Whether the confirmation page's answer was yes; where something is lost for good, only with its box ticked. */
export function parseConfirm(rawUrl: string, request: Pick<ConfirmRequest, 'loss'>): boolean {
  if (rawUrl !== `${CONFIRM_URL}yes` && !rawUrl.startsWith(`${CONFIRM_URL}yes?`)) return false;
  return !request.loss || new URL(rawUrl).searchParams.get('loss') === 'yes';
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
  return dataPage(page(title, `<form class="ask" method="get" action="${PATH_URL}allow">
<h1>${escapeText(title)}</h1>
${mustRead(`${askedBy(request.by)}
<p>${escapeText(request.cli)} wants to ${request.access === 'read' ? 'read' : 'change'} this path, which is outside the folder it works in. Allow it only if the task needs it.</p>
<h2>Path</h2><pre class="command exact" data-testid="path">${textHtml(shellWord(request.path))}</pre>
<dl><dt>Tool</dt><dd>${nameHtml(request.tool)}</dd><dt>Folder</dt><dd>${textHtml(spelled(request.folder))}</dd></dl>`, 'Scroll to the end to allow it.')}
<footer><a class="button" href="${PATH_URL}deny" autofocus>Deny</a><button type="submit" data-hold disabled>Allow</button></footer>
</form>`, PATH_URL));
}

/** The path dialog's answer: null for anything it didn't offer. */
export function parsePathAnswer(rawUrl: string): 'allow' | 'deny' | null {
  if (rawUrl === `${PATH_URL}deny`) return 'deny';
  if (rawUrl === `${PATH_URL}allow` || rawUrl.startsWith(`${PATH_URL}allow?`)) return 'allow';
  return null;
}
