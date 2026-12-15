import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fixturePath } from '../fake-cli/fakeCli';
import { contractJob, FakeServer } from '../fake-server/fakeServer';
import { FAKE_CODEX_ENV, launchApp, LaunchedApp, LIVE, runnerState, screenshotOnFailure, windowTitled } from './app';

interface JobProbe {
  __unbiaseRunner?: { job(): string | null; workspaces(): { name: string; folder: string }[] };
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

/** Whether a process started with this text in its arguments is still running. */
function processRunning(marker: string): boolean {
  try {
    return execFileSync('pgrep', ['-f', marker]).toString().trim() !== '';
  } catch {
    return false;
  }
}

function runningJob(app: ElectronApplication): Promise<string | null> {
  return app.evaluate(() => (globalThis as unknown as JobProbe).__unbiaseRunner!.job());
}

/** Screenshots for the issue, when E2E_SHOT_DIR names a folder. */
async function keepScreenshot(page: Page, name: string): Promise<void> {
  if (process.env.E2E_SHOT_DIR) await page.screenshot({ path: path.join(process.env.E2E_SHOT_DIR, `${name}.png`) });
}

const ASKING = { level: null, source: 'none', conversationId: 'C1', projectId: 'P1', agentId: null };
const SAVED_FOR_CHAT = { level: 'edit', source: 'chat', conversationId: 'C1', projectId: 'P1', agentId: null };
const SETTINGS = { agent: 'claude-code', workspace: 'demo', stepName: 'Fix the build', agentName: 'Site fixer' };

test.describe('Coding jobs, CI mode', () => {
  test.skip(LIVE, 'CI mode only');

  let server: FakeServer;
  let launched: LaunchedApp | undefined;
  let repo: string;

  test.beforeEach(async () => {
    server = await new FakeServer().start();
    repo = gitRepo();
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await launched?.app.close();
    launched = undefined;
    await server.stop();
    fs.rmSync(repo, { recursive: true, force: true });
  });

  function launch(fixture: string): Promise<LaunchedApp> {
    return launchApp({ startUrl: `${server.url}/`, env: { FAKE_CLI_FIXTURE: fixturePath('claude-code', fixture), GENFLOWLY_TEST_FOLDER: repo } });
  }

  test('a job runs end to end: folder, run dialog, the edit, events and result; the next run in the chat asks nothing', async () => {
    test.setTimeout(90_000);
    const first = server.queueJob(contractJob({ jobId: 'job_e2e_1', prompt: 'Add a line to README.md.', preferences: ASKING }, SETTINGS));
    launched = await launch('edit-files');

    const dialog = await windowTitled(launched.app, 'Run Claude Code?');
    await expect(dialog.getByText('Site fixer')).toBeVisible();
    await expect(dialog.getByText('Fix the build')).toBeVisible();
    await expect(dialog.getByText(repo)).toBeVisible();
    await expect(dialog.getByText('Add a line to README.md.')).toBeVisible();
    await expect(dialog.locator('input[name=level][value=edit]')).toBeChecked();
    await expect(dialog.locator('input[name=remember][value=chat]')).toBeChecked();
    await expect(dialog.locator('input[name=level]')).toHaveCount(3);
    await keepScreenshot(dialog, 'run-dialog');
    await dialog.getByRole('button', { name: 'Run' }).click();

    await expect.poll(() => first.status, { timeout: 20_000 }).toBe('finished');
    expect(first.events.map((e) => e.seq)).toEqual(first.events.map((_, i) => i + 1));
    expect(first.events.map((e) => e.type)).toEqual(expect.arrayContaining(['message', 'file_edit', 'usage', 'final']));
    expect(first.result).toMatchObject({
      exitStatus: 0, diffTruncated: false,
      filesChanged: [{ path: 'README.md', added: 1, removed: 0 }],
      git: { repo: true, branch: 'main', dirtyBefore: false, dirtyAfter: true },
    });
    expect(first.result!.diff).toContain('+Hello from the spike.');
    expect(first.start).toMatchObject({ folder: repo, agentVersion: '2.1.309', level: 'edit', approval: { source: 'dialog', remember: 'chat' } });
    expect(String(first.result!.finalAnswer).length).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).toContain('Hello from the spike.');
    expect(server.savedPreferences()).toEqual([{ scope: 'chat', id: 'C1', level: 'edit' }]);
    expect(await launched.app.evaluate(() => (globalThis as unknown as JobProbe).__unbiaseRunner!.workspaces())).toEqual([{ name: 'demo', folder: repo }]);
    await expect.poll(async () => (await runnerState(launched!.app)).kind).toBe('connected');

    const second = server.queueJob(contractJob({ jobId: 'job_e2e_2', prompt: 'Add another line.', preferences: SAVED_FOR_CHAT }, SETTINGS));
    await expect.poll(() => second.status, { timeout: 20_000 }).toBe('finished');
    expect(launched.app.windows().length).toBe(1);
    const log = fs.readFileSync(path.join((await runnerState(launched.app)).logs, 'runner.log'), 'utf8');
    expect(log.match(/workspace folder chosen/g)).toHaveLength(1);
  });

  test("a Codex job runs on the same runner, from Codex's recorded output: run dialog, the edit, commands, events and result", async () => {
    test.setTimeout(90_000);
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_codex', prompt: 'Add a line to README.md, then run git status.', preferences: ASKING },
      { ...SETTINGS, agent: 'codex', model: 'gpt-5.6-sol low' }));
    server.localServers.push(FAKE_LOCAL);
    launched = await launchApp({ startUrl: `${server.url}/`, env: { ...FAKE_CODEX_ENV, FAKE_CLI_FIXTURE: fixturePath('codex', 'happy-path'), GENFLOWLY_TEST_FOLDER: repo } });

    const dialog = await windowTitled(launched.app, 'Run Codex?');
    await expect(dialog.getByText('Add a line to README.md, then run git status.')).toBeVisible();
    // UA-233: Codex's commands run at Read only and at Edit files and run commands, and can read a
    // ticked local server's secrets at both; at Edit files it runs none.
    const exposed = dialog.locator('label:has(input[value="local:lms_fake"]) [data-testid="secrets-exposed"]');
    await dialog.locator('input[name=server][value="local:lms_fake"]').check();
    await expect(dialog.locator('input[name=level][value=edit]')).toBeChecked();
    await expect(exposed).toBeHidden();
    await dialog.locator('input[name=level][value=read]').check();
    await expect(exposed).toBeVisible();
    await expect(exposed).toHaveText("Its secrets can be read by this run's commands.");
    await keepScreenshot(dialog, 'run-dialog-secrets-exposed-codex-read');
    await dialog.locator('input[name=level][value=edit_and_run]').check();
    await expect(exposed).toBeVisible();
    await dialog.locator('input[name=server][value="local:lms_fake"]').uncheck();
    await expect(exposed).toBeHidden();
    await dialog.getByRole('button', { name: 'Run' }).click();

    await expect.poll(() => job.status, { timeout: 20_000 }).toBe('finished');
    const types = job.events.map((e) => e.type);
    expect(types).toEqual(expect.arrayContaining(['message', 'command', 'file_edit', 'usage', 'final']));
    expect(job.events.find((e) => e.type === 'command' && (e as { status?: string }).status === 'finished')).toMatchObject({ command: expect.stringContaining('git status'), exitCode: 0 });
    expect(job.start).toMatchObject({ folder: repo, agentVersion: '0.177.4', model: 'gpt-5.6-sol low', level: 'edit_and_run' });
    expect(job.result).toMatchObject({ exitStatus: 0, filesChanged: [{ path: 'README.md', added: 2, removed: 0 }] });
    expect(job.result!.diff).toContain('+Hello from the spike.');
    expect(String(job.result!.finalAnswer)).toBe('Git status shows `README.md` is modified.');
    // Only the job's folder was touched: the app's own folder is the fake CLI's cwd for its checks.
    expect(execFileSync('git', ['status', '--porcelain', '--', 'README.md'], { cwd: path.join(__dirname, '..', '..') }).toString()).toBe('');
  });

  test('cancelling the run dialog fails the job with "run not approved", and nothing runs', async () => {
    test.setTimeout(60_000);
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_cancel', preferences: ASKING }, SETTINGS));
    launched = await launch('edit-files');
    const dialog = await windowTitled(launched.app, 'Run Claude Code?');
    await dialog.getByRole('link', { name: 'Cancel' }).click();
    await expect.poll(() => job.status, { timeout: 10_000 }).toBe('failed');
    expect(job.failure).toEqual({ code: 'CODING_AGENT_NOT_APPROVED', params: {} });
    expect(job.events).toEqual([]);
    expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).toBe('# Demo\n');
  });

  test('Stop from the server ends the CLI within about 2 s, and the job reads stopped', async () => {
    test.setTimeout(60_000);
    const marker = `stop-marker-${Date.now()}`;
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_stop', prompt: marker, preferences: SAVED_FOR_CHAT }, SETTINGS));
    launched = await launch('stopped');
    await expect.poll(() => job.events.map((e) => `${e.type}:${e.status}`), { timeout: 15_000 }).toEqual(['command:started']);
    expect((await runnerState(launched.app)).label).toBe('Running "Fix the build" in Claude Code');
    expect(processRunning(marker)).toBe(true);
    const held = () => server.runnerCalls().heartbeats.map((r) => (JSON.parse(r.body || '{}') as { jobId?: string | null }).jobId);
    await expect.poll(() => held().includes('job_e2e_stop'), { timeout: 5_000 }).toBe(true);
    const asked = Date.now();
    server.stopJob('job_e2e_stop');
    await expect.poll(() => runningJob(launched!.app), { timeout: 5_000, intervals: [100] }).toBeNull();
    const took = Date.now() - asked;
    expect(took).toBeLessThan(3_000);
    expect(processRunning(marker)).toBe(false);
    expect(job.status).toBe('stopped');
    expect(job.result).toBeUndefined();
    expect(job.failure).toBeUndefined();
    await expect.poll(async () => (await runnerState(launched!.app)).kind).toBe('connected');
    await expect.poll(() => held().at(-1), { timeout: 20_000, intervals: [500] }).toBeNull();
    test.info().annotations.push({ type: 'stop', description: `${took} ms from Stop to the CLI ending` });
  });

  test('quitting the app mid-job ends the CLI and reports the job as stopped', async () => {
    test.setTimeout(60_000);
    const marker = `quit-marker-${Date.now()}`;
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_quit', prompt: marker, preferences: SAVED_FOR_CHAT }, SETTINGS));
    launched = await launch('stopped');
    await expect.poll(() => job.events.map((e) => `${e.type}:${e.status}`), { timeout: 15_000 }).toEqual(['command:started']);
    expect(processRunning(marker)).toBe(true);
    await launched.app.close();
    launched = undefined;
    expect(job.status).toBe('failed');
    expect(job.failure).toEqual({ code: 'CODING_AGENT_STOPPED', params: {} });
    expect(processRunning(marker)).toBe(false);
  });

  test("a job's MCP servers: a connector's call goes through the bridge, a local server's call runs with its secret, and nothing is left behind", async () => {
    test.setTimeout(60_000);
    const secret = 'tok_E2E_5f4e3d2c';
    const runFolders = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('unbiase-mcp-'));
    const before = runFolders();
    const job = server.queueJob(contractJob({
      jobId: 'job_e2e_mcp',
      preferences: { ...SAVED_FOR_CHAT, mcpServers: [
        { kind: 'connector', id: 'mcp-github', name: 'GitHub' },
        { kind: 'local', id: 'lms_fake', name: 'Fake local', command: process.execPath, args: [path.join(__dirname, '../fake-mcp/server.js')], secretNames: ['FAKE_TOKEN'] },
      ] },
    }, SETTINGS));
    launched = await launchApp({ startUrl: `${server.url}/`, env: {
      FAKE_CLI_FIXTURE: fixturePath('claude-code', 'mcp'), GENFLOWLY_TEST_FOLDER: repo,
      GENFLOWLY_TEST_SECRETS: JSON.stringify({ 'lms_fake/FAKE_TOKEN': secret }),
    } });
    await expect.poll(() => job.status, { timeout: 30_000 }).toBe('finished');

    expect(job.mcpCalls).toEqual([{ connector: 'mcp-github', tool: 'search_code', arguments: { q: 'agentPath' } }]);
    const tools = job.events.filter((e) => e.type === 'tool');
    expect(tools).toEqual([expect.objectContaining({
      tool: 'mcp__fake-local__secret_present', server: 'fake-local', status: 'used', text: `FAKE_TOKEN is set (${secret.length} characters)`,
    })]);
    expect(server.localToolReports).toEqual([{ serverId: 'lms_fake', tools: [
      { name: 'secret_present', description: 'Says whether FAKE_TOKEN is set.' },
      { name: 'echo', description: 'Returns its text.' },
      { name: 'fail', description: 'Always fails.' },
    ] }]);
    expect(runFolders()).toEqual(before);
    const logs = fs.readFileSync(path.join((await runnerState(launched.app)).logs, 'runner.log'), 'utf8');
    expect(`${logs}${JSON.stringify(job.events)}${JSON.stringify(server.requests)}`).not.toContain(secret);
  });

  const FAKE_LOCAL = { id: 'lms_fake', name: 'Fake local', command: process.execPath, args: [path.join(__dirname, '../fake-mcp/server.js')], secretNames: ['FAKE_TOKEN'] };

  test("Preferences: a local server's secret is kept on this Mac only, and Test lists and reports its tools", async () => {
    test.setTimeout(60_000);
    // A plain phrase, not a key-shaped value: it only has to be found, or not, in what was sent.
    const secret = 'typed-into-preferences';
    server.localServers.push(FAKE_LOCAL);
    launched = await launchApp({ startUrl: `${server.url}/`, env: { FAKE_CLI_FIXTURE: fixturePath('claude-code', 'happy-path'), GENFLOWLY_TEST_FOLDER: repo, GENFLOWLY_TEST_SECRETS: '{}' } });
    await expect.poll(async () => (await runnerState(launched!.app)).kind, { timeout: 20_000 }).toBe('connected');
    const window = await openPreferences(launched.app);
    const local = () => window.getByTestId('local-servers').locator('tr[data-server="lms_fake"]');
    await expect(local().locator('[data-secret="FAKE_TOKEN"]')).toContainText('not set');

    // These links open a window or start a test; the page loads again only when they're done.
    await local().getByRole('link', { name: 'Set…' }).click({ noWaitAfter: true });
    const dialog = await windowTitled(launched.app, 'FAKE_TOKEN for Fake local');
    await dialog.locator('#secret').fill(secret);
    await dialog.getByRole('button', { name: 'Save' }).click();
    await expect(local().locator('[data-secret="FAKE_TOKEN"]')).toContainText('FAKE_TOKEN: set', { timeout: 10_000 });
    expect(await launched.app.evaluate(() => (globalThis as unknown as { __unbiaseRunner: { secret(s: string, n: string): Promise<string | null> } })
      .__unbiaseRunner.secret('lms_fake', 'FAKE_TOKEN'))).toBe(secret);

    await local().getByRole('link', { name: 'Test' }).click({ noWaitAfter: true });
    await expect(local().getByTestId('test-result')).toContainText('Test passed: 3 tools (secret_present, echo, fail), shown in Settings → Connectors.', { timeout: 15_000 });
    expect(server.localToolReports.map((r) => [r.serverId, r.tools.length])).toEqual([['lms_fake', 3]]);
    await keepScreenshot(window, 'preferences-local-servers');
    expect(server.requests.some((r) => r.body.includes(secret) || r.path.includes(secret))).toBe(false);
  });

  test("the run dialog offers the account's MCP servers, none ticked; the ticked ones are this run's and are saved with the choice", async () => {
    test.setTimeout(60_000);
    server.connectors.push({ id: 'mcp-github', kind: 'mcp', label: 'GitHub' }, { id: 'stripe', kind: 'openapi', label: 'Stripe' });
    server.localServers.push(FAKE_LOCAL);
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_dialog_mcp', preferences: ASKING }, SETTINGS));
    launched = await launchApp({ startUrl: `${server.url}/`, env: {
      FAKE_CLI_FIXTURE: fixturePath('claude-code', 'mcp'), GENFLOWLY_TEST_FOLDER: repo,
      GENFLOWLY_TEST_SECRETS: JSON.stringify({ 'lms_fake/FAKE_TOKEN': 'tok_dialog_1' }),
    } });
    const dialog = await windowTitled(launched.app, 'Run Claude Code?');
    const boxes = dialog.locator('input[name=server]');
    await expect(boxes).toHaveCount(2);
    for (const box of await boxes.all()) await expect(box).not.toBeChecked();
    await keepScreenshot(dialog, 'run-dialog-servers');
    await dialog.locator('input[name=server][value="connector:mcp-github"]').check();
    // UA-233: under the ticked local server, which has a secret, a line says the run's commands can
    // read it, only while "Edit files and run commands" is chosen. It never stops the run.
    const exposed = dialog.locator('label:has(input[value="local:lms_fake"]) [data-testid="secrets-exposed"]');
    await dialog.locator('input[name=level][value=edit_and_run]').check();
    await expect(exposed).toBeHidden();
    await dialog.locator('input[name=server][value="local:lms_fake"]').check();
    await expect(exposed).toBeVisible();
    await expect(exposed).toHaveText("Its secrets can be read by this run's commands.");
    await expect(dialog.locator('[data-testid="secrets-exposed"]')).toHaveCount(1);
    await keepScreenshot(dialog, 'run-dialog-secrets-exposed');
    await dialog.locator('input[name=level][value=edit]').check();
    await expect(exposed).toBeHidden();
    await dialog.getByRole('button', { name: 'Run' }).click();

    await expect.poll(() => job.status, { timeout: 30_000 }).toBe('finished');
    // In the dialog's order: by name.
    expect(job.start?.mcpServers).toEqual([{ kind: 'local', id: 'lms_fake' }, { kind: 'connector', id: 'mcp-github' }]);
    expect(job.mcpCalls).toEqual([{ connector: 'mcp-github', tool: 'search_code', arguments: { q: 'agentPath' } }]);
    expect(job.events.filter((e) => e.type === 'tool').map((e) => [e.tool, e.status])).toEqual([['mcp__fake-local__secret_present', 'used']]);
    expect(server.preferences.get('chat#C1')?.mcpServers).toEqual([{ kind: 'local', id: 'lms_fake' }, { kind: 'connector', id: 'mcp-github' }]);
  });

  const openPreferences = async (app: ElectronApplication) => {
    await app.evaluate(() => (globalThis as unknown as { __unbiaseRunner: { openPreferences(): void } }).__unbiaseRunner.openPreferences());
    return windowTitled(app, 'Preferences');
  };

  test('Preferences lists the coding preferences saved in our app, and changing one saves it', async () => {
    test.setTimeout(60_000);
    server.savePreference('chat', 'C1', 'edit', 'Fix the build', '2026-12-12T10:00:00Z');
    server.savePreference('project', 'P1', 'read', 'Website', '2026-12-11T10:00:00Z');
    launched = await launch('edit-files');
    const window = await openPreferences(launched.app);
    const prefs = window.getByTestId('coding-preferences');
    await expect(prefs.locator('tr')).toHaveCount(2);
    await expect(prefs.locator('h3')).toHaveText(['Projects', 'Chats']);
    await expect(prefs.locator('tr[data-id="C1"]')).toContainText('Fix the build');
    await expect(prefs.locator('tr[data-id="C1"] select')).toHaveValue('edit');
    await expect(prefs.locator('tr[data-id="P1"] select')).toHaveValue('read');
    await keepScreenshot(window, 'preferences');

    await prefs.locator('tr[data-id="C1"] select').selectOption('edit_and_run');
    await prefs.locator('tr[data-id="C1"]').getByRole('button', { name: 'Save' }).click();
    await expect.poll(() => server.preferences.get('chat#C1')?.level).toBe('edit_and_run');
    await expect(window.getByTestId('coding-preferences').locator('tr[data-id="C1"] select')).toHaveValue('edit_and_run');
  });

  test('a preference saved from the run dialog shows in the open Preferences window', async () => {
    test.setTimeout(60_000);
    launched = await launch('edit-files');
    const window = await openPreferences(launched.app);
    await expect(window.getByTestId('coding-preferences')).toContainText('None saved yet.');
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_remember', preferences: ASKING }, SETTINGS));
    const dialog = await windowTitled(launched.app, 'Run Claude Code?');
    await dialog.getByRole('button', { name: 'Run' }).click();
    await expect(window.getByTestId('coding-preferences').locator('tr[data-id="C1"] select')).toHaveValue('edit', { timeout: 10_000 });
    await expect.poll(() => job.status, { timeout: 20_000 }).toBe('finished');
  });

  test('clearing a preference in Preferences makes the next run ask', async () => {
    test.setTimeout(60_000);
    server.savePreference('chat', 'C1', 'edit', 'Fix the build');
    launched = await launch('edit-files');
    const first = server.queueJob(contractJob({ jobId: 'job_e2e_saved', preferences: ASKING }, SETTINGS));
    await expect.poll(() => first.status, { timeout: 20_000 }).toBe('finished');
    expect(launched.app.windows().some((w) => w.url().startsWith('data:') && w.url().includes('Run%20Claude%20Code'))).toBe(false);

    const window = await openPreferences(launched.app);
    await window.getByTestId('coding-preferences').locator('tr[data-id="C1"]').getByRole('link', { name: 'Clear' }).click();
    await expect.poll(() => server.preferences.has('chat#C1')).toBe(false);
    await expect(window.getByTestId('coding-preferences')).toContainText('None saved yet.');

    const next = server.queueJob(contractJob({ jobId: 'job_e2e_asks', preferences: ASKING }, SETTINGS));
    const dialog = await windowTitled(launched.app, 'Run Claude Code?');
    await dialog.getByRole('link', { name: 'Cancel' }).click();
    await expect.poll(() => next.status, { timeout: 10_000 }).toBe('failed');
  });

  test('Preferences lists the workspaces on this Mac, and forgets one', async () => {
    test.setTimeout(60_000);
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_ws', preferences: SAVED_FOR_CHAT }, SETTINGS));
    launched = await launch('edit-files');
    await expect.poll(() => job.status, { timeout: 20_000 }).toBe('finished');
    const window = await openPreferences(launched.app);
    const spaces = window.getByTestId('workspaces');
    await expect(spaces.getByText('demo', { exact: true })).toBeVisible();
    await expect(spaces.getByText(repo)).toBeVisible();
    await spaces.getByRole('link', { name: 'Forget' }).click();
    await expect(window.getByTestId('workspaces').getByText(/No folders yet/)).toBeVisible();
    expect(await launched.app.evaluate(() => (globalThis as unknown as JobProbe).__unbiaseRunner!.workspaces())).toEqual([]);
  });
});
