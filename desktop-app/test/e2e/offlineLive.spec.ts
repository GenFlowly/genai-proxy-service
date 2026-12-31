import { expect, Page, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { vendorGuard, VendorGuard } from '../security/vendorGuard';
import { clickMenuItem, closeApp, launchApp, LaunchedApp, pressRun, screenshot, screenshotOnFailure, screenshotsDir, windowPresence, windowTitled } from './app';
import {
  contractProblems, facadeCalls, facadeP95, firstFrameMs, hasWebBuild, identityOf, launchLog, pageReady, recordFrames, rows, startTurn, turnFrames, UNREACHABLE_API, WEB_BUILD,
  WEB_BUILD_HELP,
} from './webBuild';

/*
 * The release's live pass of offline-first Build (UA-466), hidden: the unpackaged app as
 * `npm start` would run it, the real Mac web build, our API origin a closed port, and the real
 * Codex and Claude Code signed in on this Mac. Opt-in, never in CI: E2E_OFFLINE_LIVE=1. Each run
 * is one short prompt in a scratch git folder. The signed-in half needs the system browser and
 * is done by hand.
 */

const LIVE_RUN = process.env.E2E_OFFLINE_LIVE === '1';
const RUN_MS = 6 * 60_000;
const BUDGET = { interactiveMs: 1_500, facadeP95Ms: 20, firstFrameMs: 500 };
const WORKSPACE = 'ua466-live';

function gitRepo(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-live-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# UA-466 scratch\n\nA folder for one short coding run.\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

/** The coding events of a turn's frames, flattened. */
function codingEvents(all: Record<string, unknown>[]): Record<string, unknown>[] {
  return all.flatMap((frame) => {
    const v = frame.v as { type?: string; events?: Record<string, unknown>[] } | undefined;
    return frame.t === 'ac' && v?.type === 'step.coding' ? v.events ?? [] : [];
  });
}

test.describe('Offline-first Build, live pass (UA-466)', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(!LIVE_RUN, 'set E2E_OFFLINE_LIVE=1 to run the real CLIs');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let guard: VendorGuard;
  let profile: string;
  let repo: string;
  let launched: LaunchedApp | undefined;
  const timings: Record<string, number | string> = {};
  let reviewAgentId = '';
  const app = () => launched!.app;
  const page = (): Page => launched!.window;
  const shot = (name: string) => screenshot(app(), path.join(screenshotsDir(test.info()), `40-${name}.png`));
  const lastJob = async () => (await rows<{ id: string; status: string; agent: string }>(app(), 'select id, status, agent from build_jobs order by created_at desc limit 1'))[0];

  /** One turn from the composer with a real CLI: the run approved at `level`, the stream read to its end, the record checked. */
  async function run(agentId: string, prompt: string, dialogTitle: string, level: 'read' | 'edit', name: string): Promise<{ all: Record<string, unknown>[]; job: { id: string; status: string; agent: string }; tookMs: number }> {
    const before = (await firstFrameMs(page())).length;
    const started = Date.now();
    await startTurn(page(), agentId, prompt);
    const dialog = await windowTitled(app(), dialogTitle, 60_000);
    const choice = dialog.locator(`input[name=level][value=${level}]`);
    if (await choice.count()) await choice.check();
    await pressRun(dialog);
    const all = await turnFrames(page(), RUN_MS);
    const tookMs = Date.now() - started;
    expect(contractProblems(all)).toEqual([]);
    expect(all.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
    const job = await lastJob();
    expect(job.status).toBe('finished');
    const first = (await firstFrameMs(page()))[before];
    timings[`${name}.firstFrameMs`] = first;
    timings[`${name}.turnMs`] = tookMs;
    const activity = page().getByRole('button', { name: /agent activity/i });
    await expect(activity).toBeVisible();
    if ((await activity.getAttribute('aria-expanded')) !== 'true') await activity.click();
    await expect(page().getByTestId('activity-panel')).toBeVisible();
    await shot(name);
    return { all, job, tookMs };
  }

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    guard = vendorGuard();
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-live-profile-'));
    repo = gitRepo();
    // As npm start would run it: no fake CLI, the login shell's PATH, our API origin a closed port.
    launched = await launchApp({ userDataDir: profile, env: { GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: UNREACHABLE_API, GENFLOWLY_TEST_FOLDER: repo } });
    await pageReady(launched.window);
    await recordFrames(launched.window);
  });

  /**
   * Off the agent editor the way File › New Build Session does it, inside the page (pushState): the editor's
   * beforeunload would otherwise hold a load or the quit, with no one to answer it in hidden mode.
   */
  async function leaveEditor(): Promise<void> {
    if (!page().url().includes('/agents')) return;
    await clickMenuItem(app(), 'new-build');
    await expect(page()).toHaveURL(/\/build/, { timeout: 15_000 });
  }

  /** Build, loaded afresh so the picker lists an agent just made. */
  async function openBuild(): Promise<void> {
    await leaveEditor();
    await page().goto(`${APP_SCHEME_ORIGIN}/build`);
    await expect(page().getByTestId('agent-picker-select')).toBeVisible({ timeout: 30_000 });
    await recordFrames(page());
  }

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
  });

  test.afterAll(async () => {
    test.setTimeout(150_000);
    console.log(`UA-466 LIVE TIMINGS ${JSON.stringify(timings)}`);
    if (launched) await leaveEditor().catch(() => undefined);
    await closeApp(launched?.app);
    launched = undefined;
    // The run's log stays with the results: what the app did, and how it quit.
    const log = path.join(profile, 'logs', 'runner.log');
    if (fs.existsSync(log)) fs.copyFileSync(log, test.info().outputPath('runner.log'));
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    expect(guard.changed()).toEqual([]);
  });

  test('1. Build opens as This Mac, hidden, within the page budget', async () => {
    expect(await identityOf(app())).toEqual({ mode: 'local', user: { id: 'local', name: 'This Mac' } });
    expect(await windowPresence(app())).toEqual({ hidden: true, visible: false });
    expect(new URL(page().url()).pathname).toBe('/chat');
    const interactive = await page().evaluate(() => {
      const [navigation] = performance.getEntriesByType('navigation') as PerformanceNavigationTiming[];
      return Math.round(navigation?.domInteractive ?? -1);
    });
    timings.pageInteractiveMs = interactive;
    expect.soft(interactive, `page interactive under ${BUDGET.interactiveMs} ms`).toBeLessThan(BUDGET.interactiveMs);
    await openBuild();
    await expect(page().getByTestId('agent-picker-select').locator('option')).toHaveCount(3);
    await shot('01-build-this-mac');
  });

  test('2. a real Codex run from Build: the thinking panel live, the diff in the record', async () => {
    test.setTimeout(RUN_MS + 60_000);
    const { all, job } = await run('bundled:codex', 'Create hello.txt in this folder with exactly one line: hello from UA-466. Do nothing else.', 'Run Codex?', 'edit', '02-codex-run');
    expect(job.agent).toBe('codex');
    expect(codingEvents(all).map((event) => event.type)).toEqual(expect.arrayContaining(['final']));
    expect(fs.readFileSync(path.join(repo, 'hello.txt'), 'utf8')).toContain('hello from UA-466');
    const record = await page().evaluate(async (id) => (await fetch(`/api/v1/coding-jobs/${id}`, { headers: { Authorization: 'Bearer host-identity.local' } })).json(), job.id);
    expect(record).toMatchObject({ job: { status: 'finished', exitStatus: 0 } });
    expect(JSON.stringify((record as { job: { filesChanged?: unknown } }).job.filesChanged ?? [])).toContain('hello.txt');
    const diff = await page().evaluate(async (id) => (await fetch(`/api/v1/coding-jobs/${id}/diff`, { headers: { Authorization: 'Bearer host-identity.local' } })).text(), job.id);
    expect(diff).toContain('hello from UA-466');
    await expect(page().getByTestId('activity-panel')).toContainText('changed 1 file');
  });

  test('3. a real Claude Code run from Build, on Haiku', async () => {
    test.setTimeout(RUN_MS + 60_000);
    // The bundled agent runs Claude Code's default model; a local Code agent names Haiku, as the editor's picker offers it.
    const spec = `specVersion: 1
name: "UA-466 Claude Code on Haiku"
category: code
steps:
  - { id: code, type: CODING_AGENT, name: Claude Code, config: { agent: claude-code, model: haiku, workspace: ${WORKSPACE}, max_level: edit, time_limit_minutes: 5, input_template: "{original_query}", output_key: coding_result } }
routes:
  - { from: START, to: code }
  - { from: code, to: END }
`;
    const imported = await page().evaluate(async (body) => {
      const r = await fetch('/api/v1/agents/import', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer host-identity.local' }, body: JSON.stringify(body) });
      return { status: r.status, body: await r.json() as { agent?: { graphId: string } } };
    }, { spec });
    expect(imported.status, JSON.stringify(imported.body)).toBe(200);
    const agentId = imported.body.agent!.graphId;
    await openBuild();
    const { job } = await run(agentId, 'Append exactly one line to hello.txt: checked by Claude Code. Do nothing else.', 'Run Claude Code?', 'edit', '03-claude-code-run');
    expect(job.agent).toBe('claude-code');
    expect(fs.readFileSync(path.join(repo, 'hello.txt'), 'utf8')).toContain('checked by Claude Code');
    expect((await rows<{ model: string | null }>(app(), 'select model from build_jobs where id = ?', job.id))[0].model).toBe('haiku');
  });

  test('4. a local Code agent made on the Agents page: Codex, Read only, a review prompt, the workspace from Choose folder; then run', async () => {
    test.setTimeout(RUN_MS + 120_000);
    await page().goto(`${APP_SCHEME_ORIGIN}/agents`);
    await page().getByTestId('create-agent-button').click();
    await expect(page()).toHaveURL(/\/agents\/new$/);
    await page().getByTestId('agent-editor-name').fill('UA-466 review agent');
    await page().getByTestId('agent-editor-palette-CODING_AGENT').click();
    const editor = page().getByTestId('agent-editor-steps-coding-prompt-new-1-editor');
    await expect(editor).toBeVisible();
    await editor.click();
    await page().keyboard.type('Review the files in this folder and say in one line what they are. Change nothing.');
    await page().getByTestId('agent-editor-steps-settings-field-agent').selectOption({ label: 'Codex' });
    await page().getByTestId('agent-editor-steps-settings-field-max_level').selectOption({ label: 'Read only' });
    // The Mac's folder picker, answered by the test hook: the workspace takes the name this Mac keeps the folder under
    // (the Codex run above already named it, after its chat, so that name comes back).
    await page().getByTestId('graph-editor-choose-folder').click();
    const workspaces = () => app().evaluate(() => (globalThis as unknown as { __unbiaseRunner: { workspaces(): { name: string; folder: string }[] } }).__unbiaseRunner.workspaces());
    const known = (await workspaces()).find((w) => w.folder === repo);
    expect(known).toBeDefined();
    await expect(page().getByTestId('agent-editor-steps-settings-field-workspace')).toHaveValue(known!.name, { timeout: 15_000 });
    await shot('04-agent-editor');
    await page().getByTestId('agent-editor-save').click();
    await expect(page()).toHaveURL(/\/agents\/(?!new$)[^/]+$/, { timeout: 30_000 });
    reviewAgentId = decodeURIComponent(page().url().split('/agents/')[1]);
    const saved = await rows<{ id: string; origin: string }>(app(), 'select id, origin from build_agents where id = ?', reviewAgentId);
    expect(saved).toEqual([{ id: reviewAgentId, origin: 'local' }]);

    await openBuild();
    const { all, job } = await run(reviewAgentId, 'What is in this folder?', 'Run Codex?', 'read', '05-review-agent-run');
    expect(job.agent).toBe('codex');
    expect((await rows<{ level: string | null }>(app(), 'select level from build_jobs where id = ?', job.id))[0].level).toBe('read');
    expect(codingEvents(all).some((event) => event.type === 'file_edit')).toBe(false);
    expect(fs.readFileSync(path.join(repo, 'hello.txt'), 'utf8')).toContain('checked by Claude Code');
  });

  test('5. Settings › Mac app › Search shows the model loaded and the chunks indexed after the runs', async () => {
    test.setTimeout(120_000);
    await page().goto(`${APP_SCHEME_ORIGIN}/settings/mac-app/search`);
    await expect(page().getByRole('heading', { name: 'Search', level: 1 })).toBeVisible({ timeout: 30_000 });
    await expect(page().getByTestId('mac-search-model-loaded')).toBeVisible({ timeout: 60_000 });
    await expect.poll(async () => (await page().getByTestId('mac-search-indexed').innerText()).replace(/\D/g, ''), { timeout: 60_000 }).not.toBe('0');
    timings.searchIndexedText = await page().getByTestId('mac-search-indexed').innerText();
    const log = await launchLog(app());
    expect(log.some((line) => line.event === 'search model loaded')).toBe(true);
    await shot('06-search-settings');
  });

  test('6. a run at Read only uses search_memory to find what the last run did, and the call is in the panel', async () => {
    test.setTimeout(RUN_MS + 60_000);
    await openBuild();
    const { all } = await run(reviewAgentId, 'Use the search_memory tool to find what the last run in this folder did, then answer in one line. Do not read files.', 'Run Codex?', 'read', '07-search-memory-run');
    const tools = codingEvents(all).filter((event) => event.type === 'tool');
    expect(tools.some((event) => String(event.tool).includes('search_memory'))).toBe(true);
    timings.searchMemoryCalls = tools.filter((event) => String(event.tool).includes('search_memory')).length;
    // The step's detail in the panel names the call.
    const toggle = page().getByTestId('thinking-step-toggle').first();
    if (await toggle.count()) await toggle.click();
    await expect(page().getByTestId('activity-panel')).toContainText(/search_memory|past work/i);
    await shot('08-search-memory-detail');
  });

  test('7. the budgets, and nothing refused on the way', async () => {
    const { p95, calls } = await facadeP95(app());
    timings.facadeP95Ms = p95;
    timings.facadeCalls = calls;
    expect.soft(p95, `facade p95 under ${BUDGET.facadeP95Ms} ms over ${calls} calls`).toBeLessThanOrEqual(BUDGET.facadeP95Ms);
    for (const [name, value] of Object.entries(timings)) {
      if (name.endsWith('.firstFrameMs')) expect.soft(Number(value), `${name} under ${BUDGET.firstFrameMs} ms`).toBeLessThan(BUDGET.firstFrameMs);
    }
    // No call answered here was refused, but for a reply's activity detail, which a local coding turn has none of (404 by design); the
    // other refusals are the account's own routes the pages ask for anyway (the editor's instructions list).
    const refused = (await facadeCalls(app())).filter((call) => call.status >= 400);
    expect(refused.filter((call) => call.class !== 'forward' && !(call.status === 404 && call.path.endsWith('/activity-detail')))).toEqual([]);
    test.info().annotations.push({ type: 'forwarded refusals', description: JSON.stringify([...new Set(refused.map((call) => `${call.method} ${call.path} ${call.status}`))]) });
    expect((await launchLog(app())).filter((line) => line.event === 'app scheme request refused')).toEqual([]);
    expect(await windowPresence(app())).toEqual({ hidden: true, visible: false });
    test.info().annotations.push({ type: 'timings', description: JSON.stringify(timings) });
  });
});
