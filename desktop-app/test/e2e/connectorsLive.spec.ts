import { expect, Page, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { hostToken } from '../../src/facade/types';
import { plant, scan } from '../helpers/secretScan';
import { closeApp, launchApp, LaunchedApp, localServerDialog, pressRun, realEngineEnv, screenshot, screenshotOnFailure, screenshotsDir, secretDialog, windowTitled } from './app';
import { fakeCliEnv, hasWebBuild, logLines, pageReady, pastFirstRun, recordFrames, rows, runDialogTitle, splashGone, startTurn, turnFrames, UNREACHABLE_API, WEB_BUILD, WEB_BUILD_HELP } from './webBuild';

/*
 * P-UA-41's live checks as This Mac (UA-568, UA-570, UA-571), run by hand with E2E_CONNECTORS_LIVE=1:
 * the real Mac web build, no account and our API unreachable, a real public MCP server by its
 * address (DeepWiki, which needs no key), and one real Claude Code run on Haiku that calls it. The
 * level check runs the real Claude Code adapter over the fake CLI, so it spends nothing. The real
 * engine in its sandbox discovers, imports and calls through the app's connector gateway (UA-962..965).
 * Hidden throughout; the profile is a scratch one (E2E_CONNECTORS_PROFILE, else a temporary folder).
 */

const DEEPWIKI = 'https://mcp.deepwiki.com/mcp';
const TURN_MS = 240_000;
const AUTH = { Authorization: `Bearer ${hostToken('local')}`, 'Content-Type': 'application/json' };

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

const codingEvents = (all: Record<string, unknown>[]) => all.flatMap((frame) => {
  const v = frame.v as { type?: string; events?: Record<string, unknown>[] } | undefined;
  return frame.t === 'ac' && v?.type === 'step.coding' ? v.events ?? [] : [];
});

test.describe('Connectors as This Mac, live (P-UA-41)', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(process.env.E2E_CONNECTORS_LIVE !== '1', 'set E2E_CONNECTORS_LIVE=1');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);
  const engine = realEngineEnv();
  test.skip(!engine, 'needs the Mac venv');

  const decoys = plant('live secret');
  const shots = () => process.env.GENFLOWLY_SCREENSHOTS_DIR ?? screenshotsDir(test.info());
  let profile: string;
  let repo: string;
  let launched: LaunchedApp | undefined;
  let serverId = '';
  let agentId = '';

  test.beforeAll(() => {
    profile = process.env.E2E_CONNECTORS_PROFILE ?? fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-connectors-live-'));
    fs.mkdirSync(profile, { recursive: true });
    repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-ws-')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'README.md'), '# Demo\n');
    git('add', '.');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
  });

  test.afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));

  async function launch(env: Record<string, string>): Promise<LaunchedApp> {
    launched = await launchApp({ userDataDir: profile, env: { ...engine!, GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: UNREACHABLE_API, GENFLOWLY_TEST_FOLDER: repo, ...env } });
    const { app } = launched;
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __unbiaseRunner?: { engine(): { state: { kind: string } } | null } }).__unbiaseRunner!.engine()?.state.kind), { timeout: 120_000 }).toBe('ready');
    await pageReady(launched.window);
    await pastFirstRun(launched.app, launched.window, true);
    return launched;
  }

  test('UA-568: a Mac-run server is listed, its secret set, Tested and removed; DeepWiki by its address is discovered, connected and listed', async () => {
    test.setTimeout(180_000);
    const { app, window } = await launch({ GENFLOWLY_CLI_PATH_CLAUDE_CODE: execFileSync('/usr/bin/which', ['claude']).toString().trim() });
    const device = await bridge(window, 'device') as { id: string; name: string };
    expect(device.name).toBe(os.hostname().replace(/\.local$/, ''));

    const throwaway = await api(window, 'POST', '/v1/local-mcp-servers', { name: 'Throwaway', command: process.execPath, args: [path.join(__dirname, '../fake-mcp/server.js')], secretNames: ['FAKE_TOKEN'] });
    expect(throwaway.status).toBe(201);
    const throwawayId = (throwaway.body as { id: string }).id;
    expect((await api(window, 'GET', '/v1/connectors')).body).toMatchObject({ connectors: [{ id: throwawayId, kind: 'local', label: 'Throwaway', cloud: false, macs: [] }] });
    // A key typed as an argument is refused (UA-571).
    expect(await api(window, 'POST', '/v1/local-mcp-servers', { name: 'Typed', command: 'npx', args: [decoys.key] })).toMatchObject({ status: 400, body: { code: 'LOCAL_MCP_SERVER_ARG_SECRET' } });

    // Secrets are set and servers tested from Settings, where the web app does it (UA-719).
    await window.goto(new URL('/settings/connectors/connectors', window.url()).href);
    await pageReady(window);
    const setting = bridge(window, 'setLocalSecret', throwawayId, 'FAKE_TOKEN');
    const dialog = await secretDialog(app, 'FAKE_TOKEN', 'Throwaway');
    await dialog.locator('#secret').fill(decoys.password);
    await dialog.getByRole('button', { name: 'Save' }).click();
    expect(await setting).toBe(true);
    // Its command line comes from the account: it starts once allowed on this Mac (UA-681).
    const testing = bridge(window, 'testLocalServer', throwawayId);
    await (await localServerDialog(app, 'Throwaway')).getByRole('button', { name: 'Allow once' }).click();
    expect(await testing).toEqual({ tools: ['secret_present', 'echo', 'fail'], reported: true });
    expect((await api(window, 'GET', '/v1/connectors')).body).toMatchObject({ connectors: [{ id: throwawayId, toolCount: 3, macs: [device] }] });
    await window.goto(new URL('/settings/connectors/connectors', window.url()).href);
    await pageReady(window);
    await splashGone(window);
    await expect(window.getByText('Throwaway').first()).toBeVisible({ timeout: 30_000 });
    await screenshot(app, path.join(shots(), 'mac-live-local-server-listed.png'));
    expect(await api(window, 'DELETE', `/v1/connectors/${throwawayId}`)).toEqual({ status: 200, body: { id: throwawayId, removed: 3, rowsDeleted: 1 } });
    expect((await api(window, 'GET', '/v1/connectors')).body).toEqual({ connectors: [] });

    // The one the run uses: a Mac-run server with a secret, and DeepWiki by its address.
    const kept = await api(window, 'POST', '/v1/local-mcp-servers', { name: 'Fake local', command: process.execPath, args: [path.join(__dirname, '../fake-mcp/server.js')], secretNames: ['FAKE_TOKEN'] });
    serverId = (kept.body as { id: string }).id;
    const settingKept = bridge(window, 'setLocalSecret', serverId, 'FAKE_TOKEN');
    const keptDialog = await secretDialog(app, 'FAKE_TOKEN', 'Fake local');
    await keptDialog.locator('#secret').fill(decoys.password);
    await keptDialog.getByRole('button', { name: 'Save' }).click();
    expect(await settingKept).toBe(true);

    const discovered = await api(window, 'POST', '/v1/connectors/mcp/discover', { serverUrl: DEEPWIKI, credentialRef: '', headers: {} });
    expect(discovered).toMatchObject({ status: 200, body: { ok: true } });
    const tools = (discovered.body as { tools: { name: string }[] }).tools;
    expect(tools.map((t) => t.name)).toEqual(expect.arrayContaining(['read_wiki_structure', 'read_wiki_contents']));
    const connected = await api(window, 'POST', '/v1/connectors/mcp/connect', { serverUrl: DEEPWIKI, label: 'DeepWiki', credentialRef: '', headers: {}, tools });
    expect(connected).toMatchObject({ status: 200, body: { connector: { id: 'deepwiki', kind: 'mcp', ref: DEEPWIKI, cloud: false, macs: [device] } } });
    await window.reload();
    await pageReady(window);
    await splashGone(window);
    await expect(window.getByText('DeepWiki').first()).toBeVisible({ timeout: 30_000 });
    await screenshot(app, path.join(shots(), 'mac-live-connectors-listed.png'));

    const created = await api(window, 'POST', '/v1/agents/graph', {
      name: 'UA-570 live: DeepWiki on Haiku', maxIterations: 1, entryPoint: 'new-1', category: 'CODE',
      edges: JSON.stringify({ edges: [{ from: 'new-1', to: '__end__' }] }),
      layout: JSON.stringify({ positions: { 'new-1': { x: 10, y: 20 }, __end__: { x: 10, y: 200 } } }),
      nodes: [{ tempId: 'new-1', nodeType: 'CODING_AGENT', name: 'Ask DeepWiki', config: JSON.stringify({ agent: 'claude-code', model: 'haiku', workspace: 'ua570-live', input_template: '{original_query}', output_key: 'generated_response' }) }],
    });
    expect([200, 201]).toContain(created.status);
    agentId = (created.body as { graphId: string }).graphId;
  });

  test('an OpenAPI spec by its address is previewed, imported, listed with its key names, and removed, as This Mac', async () => {
    test.setTimeout(120_000);
    const spec = 'https://raw.githubusercontent.com/OAI/learn.openapis.org/main/examples/v3.0/petstore-expanded.yaml';
    const { window } = await launch({});
    const previewed = await api(window, 'POST', '/v1/connectors/openapi/preview', { specUrl: spec, credentialRef: 'PETS' });
    expect(previewed).toMatchObject({ status: 200, body: { ok: true } });
    const operations = (previewed.body as { operations: { name: string }[] }).operations;
    expect(operations.map((o) => o.name)).toContain('find_pet_by_id');
    const imported = await api(window, 'POST', '/v1/connectors/openapi/import', { specUrl: spec, credentialRef: 'PETS', operations: operations.filter((o) => o.name === 'find_pet_by_id') });
    expect(imported).toMatchObject({ status: 200, body: { connector: { kind: 'openapi', toolCount: 1, cloud: false }, tools: [{ name: 'find_pet_by_id', status: 'active' }] } });
    const id = (imported.body as { connector: { id: string } }).connector.id;
    expect((await api(window, 'GET', '/v1/tools')).body).toMatchObject({ tools: [{ name: 'find_pet_by_id', credentialRef: 'PETS', originRef: spec }] });
    expect(await api(window, 'DELETE', `/v1/connectors/${id}`)).toEqual({ status: 200, body: { id, removed: 1, rowsDeleted: 1 } });
  });

  test('UA-570: a Claude Code run on Haiku calls DeepWiki from the app; at Edit files the Mac-run server with a secret runs too', async () => {
    test.setTimeout(TURN_MS + 120_000);
    const record = path.join(profile, 'cli-input.jsonl');
    const { app, window } = await launch({ GENFLOWLY_CLI_PATH_CLAUDE_CODE: execFileSync('/usr/bin/which', ['claude']).toString().trim() });
    await window.goto(new URL('/build', window.url()).href);
    await pageReady(window);
    await recordFrames(window);
    await startTurn(window, agentId, 'Call the deepwiki tool read_wiki_structure once with repoName "modelcontextprotocol/typescript-sdk". Reply with only the first topic title it lists. Do not read, edit or run anything else.');
    const run = await windowTitled(app, runDialogTitle('claude-code'), 60_000);
    await run.locator('input[name=server][value="connector:deepwiki"]').check();
    await run.locator(`input[name=server][value="local:${serverId}"]`).check();
    await run.locator('input[name=level][value=edit]').check();
    await run.screenshot({ path: path.join(shots(), 'mac-live-run-dialog-edit.png') });
    await pressRun(run);
    await (await localServerDialog(app, 'Fake local', 60_000)).getByRole('button', { name: 'Allow once' }).click();
    const all = await turnFrames(window, TURN_MS);
    expect(all.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
    const events = codingEvents(all);
    expect(events.filter((e) => e.type === 'tool' && String(e.tool).startsWith('mcp__deepwiki__')).map((e) => e.status)).toContain('used');
    expect(events.some((e) => String(e.text ?? '').includes('left out'))).toBe(false);
    const [job] = await rows<{ id: string }>(app, 'select id from build_jobs order by created_at desc limit 1');
    const record_ = await api(window, 'GET', `/v1/coding-jobs/${job.id}`);
    expect((record_.body as { mcpCalls: { connector: string; status: string }[] }).mcpCalls.map((c) => [c.connector, c.status])).toContainEqual(['deepwiki', 'used']);
    // The Mac-run server was started for the run at Edit files: its tools were there for the CLI.
    expect((await logLines(app)).some((line) => line.event === 'mcp server skipped')).toBe(false);
    await window.getByRole('button', { name: /agent activity/i }).last().click();
    await screenshot(app, path.join(shots(), 'mac-live-haiku-deepwiki-run.png'));
    fs.writeFileSync(record, JSON.stringify({ frames: all, job: record_.body }));
  });

  test('UA-571: at Edit files and run commands the Mac-run server with a secret is left out, and the run says why (real adapter, fake CLI)', async () => {
    test.setTimeout(TURN_MS);
    const input = path.join(profile, 'fake-cli-input.jsonl');
    const { app, window } = await launch({ ...fakeCliEnv('claude-code', 'happy-path'), FAKE_CLI_RECORD_INPUT: input });
    agentId ||= (await rows<{ id: string }>(app, `select id from build_agents where account_id = 'local' order by created_at desc limit 1`))[0].id;
    serverId ||= (await rows<{ id: string }>(app, `select id from build_local_mcp_servers where account_id = 'local' and deleted_at is null and name = 'Fake local'`))[0].id;
    // The Haiku run's conversation, as the page shows it: the step and the DeepWiki call in the thinking panel.
    const [ran] = await rows<{ id: string }>(app, `select conversation_id as id from build_jobs where agent = 'claude-code' and status = 'finished' order by created_at limit 1`);
    if (ran) {
      await window.goto(new URL(`/build/${ran.id}`, window.url()).href);
      await pageReady(window);
      await splashGone(window);
      await window.getByRole('button', { name: /agent activity/i }).last().click();
      await window.getByTestId('thinking-step').first().click();
      await expect(window.getByTestId('activity-panel')).toContainText('read_wiki_structure', { timeout: 20_000 });
      await window.getByTestId('activity-panel').getByText(/read_wiki_structure/).last().scrollIntoViewIfNeeded();
      await screenshot(app, path.join(shots(), 'mac-live-haiku-deepwiki-run.png'));
    }
    // This launch's folder is a new one: the step's workspace is asked for again.
    if ((await bridge(window, 'folders') as { name: string }[]).some((f) => f.name === 'ua570-live')) {
      await window.goto(new URL('/settings', window.url()).href);
      await bridge(window, 'forgetFolder', 'ua570-live');
    }
    await window.goto(new URL('/build', window.url()).href);
    await pageReady(window);
    await recordFrames(window);
    await startTurn(window, agentId, 'Add a line to README.md');
    const run = await windowTitled(app, runDialogTitle('claude-code'), 60_000);
    await run.locator(`input[name=server][value="local:${serverId}"]`).check();
    await run.locator('input[name=level][value=edit_and_run]').check();
    await expect(run.locator('[data-testid="secrets-exposed"]')).toHaveText('Fake local is left out of this run: at this level, commands could read its key.');
    await run.screenshot({ path: path.join(shots(), 'mac-live-run-dialog-edit-and-run.png') });
    await pressRun(run);
    await (await localServerDialog(app, 'Fake local', 60_000)).getByRole('button', { name: 'Allow once' }).click();
    const all = await turnFrames(window, TURN_MS);
    expect(codingEvents(all).map((e) => e.text)).toContain('Fake local is left out of this run: at this level, commands could read its key.');
    expect(fs.readFileSync(input, 'utf8')).not.toContain('fake-mcp/server.js');
    await window.getByRole('button', { name: /agent activity/i }).last().click();
    await window.getByTestId('thinking-step').first().click();
    await screenshot(app, path.join(shots(), 'mac-live-left-out-message.png'));

    // No secret anywhere it doesn't belong: the store, the logs, the CLI's setup, argv and environment, the run's frames.
    const logs = (await logLines(app)).map((line) => JSON.stringify(line)).join('\n');
    const live = fs.existsSync(path.join(profile, 'cli-input.jsonl')) ? fs.readFileSync(path.join(profile, 'cli-input.jsonl'), 'utf8') : '';
    expect(scan(decoys, {
      files: [path.join(profile, 'agent-data', 'index.sqlite'), path.join(profile, 'secrets.json'), path.join(profile, 'logs', 'runner.log')],
      captures: { logs, cli: fs.readFileSync(input, 'utf8'), frames: JSON.stringify(all), liveRun: live },
    })).toEqual([]);
  });

  test("the secret typed for the Mac-run server is in the clear nowhere in the profile: not the store, the logs, the vault's file or a run's record", async () => {
    test.setTimeout(120_000);
    const { app } = await launch({ GENFLOWLY_CLI_PATH_CLAUDE_CODE: execFileSync('/usr/bin/which', ['claude']).toString().trim() });
    serverId ||= (await rows<{ id: string }>(app, `select id from build_local_mcp_servers where account_id = 'local' and deleted_at is null and name = 'Fake local'`))[0].id;
    const typed = await app.evaluate((_electron, id) => (globalThis as unknown as { __unbiaseRunner: { secret(s: string, n: string): Promise<string | null> } }).__unbiaseRunner.secret(id, 'FAKE_TOKEN'), serverId);
    expect(typed).toBeTruthy();
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile() && fs.statSync(full).size < 50 * 1024 * 1024) files.push(full);
      }
    };
    walk(profile);
    expect(files).toEqual(expect.arrayContaining([path.join(profile, 'agent-data', 'index.sqlite'), path.join(profile, 'secrets.json'), path.join(profile, 'logs', 'runner.log')]));
    expect(scan({ label: 'typed', token: typed!, key: typed!, password: typed! }, { files })).toEqual([]);
  });
});
