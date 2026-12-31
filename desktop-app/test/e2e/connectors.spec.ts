import { expect, Page, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { hostToken } from '../../src/facade/types';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { connectorAddressTitle } from '../../src/main/jobDialogs';
import { plant, scan } from '../helpers/secretScan';
import { closeApp, DIALOG_MS, launchApp, LaunchedApp, LIVE, localServerDialog, pressRun, readToEnd, realEngineEnv, refuse, screenshot, screenshotOnFailure, screenshotsDir, secretDialog, windowTitled } from './app';
import { loopbackCertificate, startTlsFakeMcp } from './tlsFakes';
import { bundledAgent, conversationIdOf, fakeCliEnv, hasWebBuild, logLines, pageReady, pastFirstRun, recordFrames, rows, runDialogTitle, splashGone, startTurn, turnFrames, UNREACHABLE_API, WEB_BUILD, WEB_BUILD_HELP } from './webBuild';

/*
 * Connectors without an account (P-UA-41: UA-568, UA-570), CI mode: the real Mac web build as This
 * Mac, our API unreachable, a fake MCP server over Streamable HTTP and TLS on the loopback standing in
 * for a remote connector, the coding CLI the fake one. A remote connector is discovered, connected
 * and called by the real engine in its sandbox, through the app's connector gateway (UA-962..965).
 * Hidden throughout.
 */

const TURN_MS = 90_000;
const AUTH = { Authorization: `Bearer ${hostToken('local')}`, 'Content-Type': 'application/json' };
const MCP_AUTH = { Authorization: 'Bearer {{credential.token}}' };

/** One of the page's API calls, made from the page as the web app makes it. */
async function api(page: Page, method: string, apiPath: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  return page.evaluate(async ([m, p, b, headers]) => {
    const response = await fetch(`/api${p}`, { method: m, headers, ...(b !== undefined && { body: JSON.stringify(b) }) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }, [method, apiPath, body, AUTH] as const);
}

function bridge(page: Page, call: string, ...args: unknown[]): Promise<unknown> {
  return page.evaluate(([name, values]) => (window as unknown as { unbiaseCode: Record<string, (...a: unknown[]) => Promise<unknown>> })
    .unbiaseCode[name as string](...(values as unknown[])), [call, args] as const);
}

function gitRepo(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-ws-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

const connectorsOf = (reply: { body: unknown }) => (reply.body as { connectors: { id: string; kind: string; label: string; toolCount: number; cloud: boolean; macs: { id: string; name: string }[] }[] }).connectors;

test.describe('Connectors without an account (P-UA-41), CI mode', () => {
  test.skip(LIVE, 'CI mode only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  const decoys = plant('connector key');
  const engine = realEngineEnv();
  const tls = loopbackCertificate();
  let remote: Awaited<ReturnType<typeof startTlsFakeMcp>>;
  let repo: string;
  let record: string;
  let launched: LaunchedApp | undefined;

  test.beforeEach(async () => {
    remote = await startTlsFakeMcp(tls, decoys.token);
    repo = gitRepo();
    record = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-record-')), 'input.jsonl');
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
    await remote.close();
    fs.rmSync(repo, { recursive: true, force: true });
    fs.rmSync(path.dirname(record), { recursive: true, force: true });
  });

  /** The app, with the real engine for a remote connector (`withEngine`). */
  async function launch(withEngine = false): Promise<LaunchedApp> {
    launched = await launchApp({ env: {
      ...(withEngine && engine), GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: UNREACHABLE_API, GENFLOWLY_TEST_FOLDER: repo, GENFLOWLY_TEST_MCP_HTTP: '1',
      GENFLOWLY_TEST_CONNECTOR_CA: tls.file, ...fakeCliEnv('claude-code', 'connector'), FAKE_CLI_RECORD_INPUT: record,
    } });
    if (withEngine) {
      const { app } = launched;
      await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __unbiaseRunner?: { engine(): { state: { kind: string } } | null } }).__unbiaseRunner!.engine()?.state.kind), { timeout: 120_000 }).toBe('ready');
    }
    await pageReady(launched.window);
    if (withEngine) await pastFirstRun(launched.app, launched.window, true);
    // Chat is the home as This Mac too (I-9 rule 39); the turns here run in Build.
    await launched.window.goto(`${APP_SCHEME_ORIGIN}/build`);
    await pageReady(launched.window);
    return launched;
  }

  test('a Mac-run server shows in the list as This Mac, its secret is set and tested, and Remove takes it away', async () => {
    test.setTimeout(90_000);
    const { app, window, userDataDir } = await launch();
    const created = await api(window, 'POST', '/v1/local-mcp-servers', { name: 'Fake local', command: process.execPath, args: [path.join(__dirname, '../fake-mcp/server.js')], secretNames: ['FAKE_TOKEN'] });
    expect(created.status).toBe(201);
    const id = (created.body as { id: string }).id;
    const device = await bridge(window, 'device') as { id: string; name: string };
    expect(device).toEqual({ id: expect.any(String), name: os.hostname().replace(/\.local$/, '') });
    let listed = await api(window, 'GET', '/v1/connectors');
    expect(listed.status).toBe(200);
    expect(connectorsOf(listed)).toEqual([expect.objectContaining({ id, kind: 'local', label: 'Fake local', cloud: false, macs: [] })]);

    // Secrets are set and servers tested from Settings, where the web app does it (UA-719).
    await window.goto(new URL('/settings/connectors/connectors', window.url()).href);
    await pageReady(window);
    const setting = bridge(window, 'setLocalSecret', id, 'FAKE_TOKEN');
    const dialog = await secretDialog(app, 'FAKE_TOKEN', 'Fake local');
    await dialog.locator('#secret').fill(decoys.password);
    await dialog.getByRole('button', { name: 'Save' }).click();
    expect(await setting).toBe(true);
    const testing = bridge(window, 'testLocalServer', id);
    await (await localServerDialog(app, 'Fake local')).getByRole('button', { name: 'Allow once' }).click();
    expect(await testing).toEqual({ tools: ['secret_present', 'echo', 'fail'], reported: true });
    listed = await api(window, 'GET', '/v1/connectors');
    expect(connectorsOf(listed)).toEqual([expect.objectContaining({ id, toolCount: 3, macs: [device] })]);

    await window.goto(new URL('/settings/connectors/connectors', window.url()).href);
    await pageReady(window);
    await splashGone(window);
    await expect(window.getByText('Fake local').first()).toBeVisible({ timeout: 20_000 });
    await screenshot(app, path.join(screenshotsDir(test.info()), 'mac-e2e-local-server-listed.png'));

    expect(await api(window, 'DELETE', `/v1/connectors/${id}`)).toEqual({ status: 200, body: { id, removed: 3, rowsDeleted: 1 } });
    expect(connectorsOf(await api(window, 'GET', '/v1/connectors'))).toEqual([]);
    expect(await bridge(window, 'localSecrets')).toEqual({});
    const logs = (await logLines(app)).map((line) => JSON.stringify(line)).join('\n');
    expect(scan(decoys, { files: [path.join(userDataDir, 'agent-data', 'index.sqlite')], captures: { logs } })).toEqual([]);
  });

  test('the app quits while several of its questions wait (UA-803)', async () => {
    test.setTimeout(90_000);
    const { app, window } = await launch();
    const ids: string[] = [];
    for (const name of ['One', 'Two', 'Three']) {
      const created = await api(window, 'POST', '/v1/local-mcp-servers', { name, command: process.execPath, args: [path.join(__dirname, '../fake-mcp/server.js'), name], secretNames: ['FAKE_TOKEN'] });
      ids.push((created.body as { id: string }).id);
    }
    await window.goto(new URL('/settings/connectors/connectors', window.url()).href);
    await pageReady(window);
    // Not waited for: the page goes with the app.
    await window.evaluate((all) => {
      const { unbiaseCode } = window as unknown as { unbiaseCode: Record<string, (...a: string[]) => Promise<unknown>> };
      for (const id of all) for (const asked of [unbiaseCode.testLocalServer(id), unbiaseCode.setLocalSecret(id, 'FAKE_TOKEN')]) asked.catch(() => undefined);
    }, ids);
    await expect.poll(() => app.windows().length, { timeout: DIALOG_MS }).toBe(2);
    // The others are in the line by then.
    await window.waitForTimeout(1_000);
    expect(app.windows()).toHaveLength(2);
    // Fails if the app is still there after its time to quit.
    await closeApp(app);
  });

  test("an MCP server by its address is connected with its key in the vault, and a Claude Code run calls it through the engine and the gateway, never through the CLI's config (UA-570, UA-964)", async () => {
    test.skip(!engine, 'needs the Mac venv');
    test.setTimeout(TURN_MS + 180_000);
    const { app, window, userDataDir } = await launch(true);
    expect((await api(window, 'GET', '/v1/tool-credentials/sealing-key')).body).toEqual({ local: true });
    expect((await api(window, 'POST', '/v1/tool-credentials', { toolType: 'FAKE', authType: 'api_key', credentials: { token: decoys.token }, addresses: [remote.url] })).status).toBe(200);
    const discovered = await api(window, 'POST', '/v1/connectors/mcp/discover', { serverUrl: remote.url, credentialRef: 'FAKE', headers: MCP_AUTH });
    expect(discovered).toMatchObject({ status: 200, body: { ok: true, server_name: 'fake-remote', tool_count: 4 } });
    const tools = (discovered.body as { tools: { name: string }[] }).tools.filter((t) => t.name === 'echo' || t.name === 'authorized');
    const connected = await api(window, 'POST', '/v1/connectors/mcp/connect', { serverUrl: remote.url, label: 'Fake remote', credentialRef: 'FAKE', headers: MCP_AUTH, tools });
    expect(connected).toMatchObject({ status: 200, body: { connector: { id: 'fake_remote', kind: 'mcp', toolCount: 2, cloud: false } } });
    const device = await bridge(window, 'device');
    expect(connectorsOf(await api(window, 'GET', '/v1/connectors'))).toEqual([expect.objectContaining({ id: 'fake_remote', label: 'Fake remote', macs: [device] })]);

    await recordFrames(window);
    await startTurn(window, bundledAgent('claude-code'), 'Echo through the connector.');
    const run = await windowTitled(app, runDialogTitle('claude-code'), 30_000);
    await run.locator('input[name=server][value="connector:fake_remote"]').check();
    await run.locator('input[name=level][value=edit]').check();
    await pressRun(run);
    const all = await turnFrames(window, TURN_MS);
    expect(all.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
    const events = all.flatMap((frame) => {
      const v = frame.v as { type?: string; events?: Record<string, unknown>[] } | undefined;
      return frame.t === 'ac' && v?.type === 'step.coding' ? v.events ?? [] : [];
    });
    expect(events.filter((e) => e.type === 'tool').map((e) => [e.tool, e.status])).toEqual([['mcp__fake-remote__echo', 'used']]);
    expect(events.some((e) => String(e.text ?? '').includes('left out'))).toBe(false);
    expect(remote.calls).toEqual([{ tool: 'echo', arguments: { text: 'from the run' } }]);
    await conversationIdOf(window);

    const [job] = await rows<{ id: string }>(app, 'select id from build_jobs');
    const recordReply = await api(window, 'GET', `/v1/coding-jobs/${job.id}`);
    expect((recordReply.body as { mcpCalls: unknown[] }).mcpCalls).toEqual([expect.objectContaining({ call: 1, connector: 'fake_remote', server: 'fake-remote', tool: 'echo', status: 'used', excerpt: 'from the run', isError: false })]);
    await window.getByRole('button', { name: /agent activity/i }).click();
    await window.getByTestId('thinking-step').first().click();
    await expect(window.getByTestId('activity-panel')).toContainText('echo');
    await window.getByTestId('activity-panel').getByText(/echo/).last().scrollIntoViewIfNeeded();
    await screenshot(app, path.join(screenshotsDir(test.info()), 'mac-e2e-connector-run.png'));

    // The key went to the server in its header and nowhere else: not the store, the logs, the CLI's setup, argv or environment.
    const input = fs.readFileSync(record, 'utf8');
    expect(input).toContain('"--mcp-config"');
    const logs = (await logLines(app)).map((line) => JSON.stringify(line)).join('\n');
    expect(scan(decoys, { files: [path.join(userDataDir, 'agent-data', 'index.sqlite'), path.join(userDataDir, 'logs', 'runner.log')], captures: { cli: input, logs, frames: JSON.stringify(all) } })).toEqual([]);
    expect(remote.headers.every((h) => h.authorization === `Bearer ${decoys.token}`)).toBe(true);

    expect(await api(window, 'DELETE', '/v1/connectors/fake_remote')).toEqual({ status: 200, body: { id: 'fake_remote', removed: 2, rowsDeleted: 1 } });
    expect((await api(window, 'GET', '/v1/tool-credentials')).body).toEqual({ toolCredentialStatuses: [] });
  });

  test("a key that was never allowed to go to a connector's address is asked about at its first use: Deny sends nothing, Always allow is kept (UA-663)", async () => {
    test.skip(!engine, 'needs the Mac venv');
    test.setTimeout(2 * TURN_MS + 180_000);
    const { app, window } = await launch(true);
    // As after a sync: the key is on this Mac, and nobody typed it for this address.
    expect((await api(window, 'POST', '/v1/tool-credentials', { toolType: 'FAKE', authType: 'api_key', credentials: { token: decoys.token } })).status).toBe(200);
    expect((await api(window, 'POST', '/v1/connectors/mcp/connect', { serverUrl: remote.url, label: 'Fake remote', credentialRef: 'FAKE', headers: MCP_AUTH, tools: [{ name: 'echo', description: 'Echoes.' }] })).status).toBe(200);
    const origin = new URL(remote.url).origin;
    const turn = async (answer: (dialog: Page) => Promise<void>) => {
      await window.goto(`${APP_SCHEME_ORIGIN}/build`);
      await pageReady(window);
      await recordFrames(window);
      await startTurn(window, bundledAgent('claude-code'), 'Echo through the connector.');
      const run = await windowTitled(app, runDialogTitle('claude-code'), 30_000);
      await run.locator('input[name=server][value="connector:fake_remote"]').check();
      await run.locator('input[name=level][value=edit]').check();
      await run.locator('input[name=remember][value=run]').check();
      await pressRun(run);
      const dialog = await windowTitled(app, connectorAddressTitle({ isPublic: true, viaProxy: false }), 30_000);
      await expect(dialog.getByTestId('address')).toHaveText(origin);
      for (const name of ['FAKE', 'Fake remote']) await expect(dialog.getByText(name, { exact: true })).toBeVisible();
      expect(remote.headers).toEqual([]);
      await answer(dialog);
      return JSON.stringify(await turnFrames(window, TURN_MS));
    };

    expect(await turn((dialog) => refuse(dialog, 'Deny'))).toContain(`Fake remote is left out of this run: sending its key to ${origin} wasn't allowed on this Mac.`);
    expect([remote.headers, remote.calls]).toEqual([[], []]);

    expect(await turn(async (dialog) => {
      await dialog.screenshot({ path: path.join(screenshotsDir(test.info()), 'mac-e2e-connector-key-dialog.png') });
      await readToEnd(dialog);
      await dialog.getByRole('button', { name: 'Always allow' }).click();
    })).not.toContain('left out');
    expect(remote.calls).toEqual([{ tool: 'echo', arguments: { text: 'from the run' } }]);
    // Discovery with the same key at the same address asks no more.
    expect(await api(window, 'POST', '/v1/connectors/mcp/discover', { serverUrl: remote.url, credentialRef: 'FAKE', headers: MCP_AUTH })).toMatchObject({ status: 200, body: { ok: true } });
    expect(app.windows()).toHaveLength(1);
  });
});
