import { expect, test } from '@playwright/test';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import type { ElectronApplication } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { closeApp, launchApp, LaunchedApp, LIVE, realEngineEnv, screenshot, screenshotOnFailure, screenshotsDir } from './app';
import {
  approveRun, bundledAgent, contractProblems, fakeCliEnv, frames, hasWebBuild, identityOf, pageReady, recordFrames, rows, runningJob, startTurn, turnFrames,
  UNREACHABLE_API, WEB_BUILD, WEB_BUILD_HELP, pastFirstRun } from './webBuild';

/*
 * Coding runs through the engine sidecar's graph (UA-614), CI mode: the real Mac web build from
 * the app scheme, the real sidecar from this checkout, our API unreachable, the coding CLI the
 * fake one. The turn is the sidecar's: its Coding agent step hands the job to Electron's runner
 * through the coding port, and the page sees the sidecar's frames.
 */

const TURN_MS = 120_000;

interface EngineProbe {
  __unbiaseRunner?: { engine(): { state: { kind: string }; pid: number | null } | null; relayRoutes(): { engine: string[]; table: string[] } };
}

const engineOf = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as EngineProbe).__unbiaseRunner!.engine());
const relayRoutes = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as EngineProbe).__unbiaseRunner!.relayRoutes());

function gitRepo(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-ws-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

/** Rows of the sidecar's own store, read from its file as a person's sqlite3 would, never written. */
function engineRows(profile: string, sql: string): Record<string, unknown>[] {
  const file = path.join(profile, 'engine-data', 'engine.sqlite');
  const out = execFileSync('sqlite3', ['-readonly', '-json', `file:${file}?mode=ro`, sql]).toString().trim();
  return out ? (JSON.parse(out) as Record<string, unknown>[]) : [];
}

/** The step.coding events of a turn's frames, flattened: what the thinking panel was given. */
function codingEvents(all: Record<string, unknown>[]): Record<string, unknown>[] {
  return all.flatMap((frame) => {
    const v = frame.v as { type?: string; events?: Record<string, unknown>[] } | undefined;
    return frame.t === 'ac' && v?.type === 'step.coding' ? v.events ?? [] : [];
  });
}

test.describe('Coding runs through the engine sidecar (UA-614), CI mode', () => {
  const engine = realEngineEnv();
  test.describe.configure({ mode: 'serial' });
  test.skip(LIVE || !engine, 'CI mode with the Mac venv only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let profile: string;
  let repo: string;
  let launched: LaunchedApp | undefined;

  test.beforeAll(() => {
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-engine-coding-'));
    repo = gitRepo();
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
  });

  test.afterAll(() => {
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });

  async function launch(agent: 'codex' | 'claude-code', fixture: string): Promise<LaunchedApp> {
    launched = await launchApp({
      userDataDir: profile,
      env: { ...engine!, GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: UNREACHABLE_API, GENFLOWLY_TEST_FOLDER: repo, ...fakeCliEnv(agent, fixture) },
    });
    await expect.poll(async () => (await engineOf(launched!.app))?.state.kind, { timeout: 120_000 }).toBe('ready');
    await pageReady(launched.window);
    await pastFirstRun(launched.app, launched.window, true);
    // Chat is the home as This Mac too (I-9 rule 39); these turns run in Build.
    await launched.window.goto(`${APP_SCHEME_ORIGIN}/build`);
    await pageReady(launched.window);
    return launched;
  }

  test('a bundled Codex agent as This Mac: the sidecar runs the step through the runner, the frames reach the thinking panel, the edit lands', async () => {
    test.setTimeout(TURN_MS + 180_000);
    const { app, window } = await launch('codex', 'edit-files');
    await app.evaluate(({ session }) => session.defaultSession.enableNetworkEmulation({ offline: true }));
    expect(await identityOf(app)).toEqual({ mode: 'local', user: { id: 'local', name: 'This Mac' } });
    await recordFrames(window);
    await startTurn(window, bundledAgent('codex'), 'Add a line to README.md');
    await approveRun(app, 'codex');
    const all = await turnFrames(window, TURN_MS);
    expect(all[0]).toMatchObject({ t: 'run' });
    expect(all.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
    expect(contractProblems(all)).toEqual([]);
    const events = codingEvents(all);
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining(['message', 'file_edit', 'final']));
    expect(all.filter((frame) => frame.t === 'c').map((frame) => String(frame.v)).join('')).toContain('Appended the line');
    expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).toContain('Hello from the spike.');
    // The job ran in Electron's runner, for This Mac, linked to the sidecar's conversation.
    const [job] = await rows<{ status: string; account_id: string; conversation_id: string; workspace: string }>(app, 'select status, account_id, conversation_id, workspace from build_jobs');
    expect(job).toMatchObject({ status: 'finished', account_id: 'local' });
    const conversations = engineRows(profile, "select pk from items where account_id = 'local' and tbl = 'Conversation'");
    expect(conversations.map((row) => row.pk)).toContain(job.conversation_id);
    const replies = engineRows(profile, `select json_extract(body, '$.role') as role, json_extract(body, '$.text') as text from items where tbl = 'Message' and json_extract(body, '$.conversationId') = '${job.conversation_id}'`);
    expect(replies.map((row) => row.role).sort()).toEqual(['assistant', 'user']);
    expect(replies.find((row) => row.role === 'assistant')!.text).toContain('Appended the line');
    // The turn, its stop and its reattach are the sidecar's; the TypeScript orchestrator answered nothing.
    const { engine: byEngine } = await relayRoutes(app);
    expect(byEngine).toContain('POST /v1/generate-text-stream');
    await window.getByRole('button', { name: /agent activity/i }).click();
    await expect(window.getByTestId('activity-panel')).toBeVisible();
    await expect(window.getByTestId('thinking-step').first()).toContainText('Codex');
    await screenshot(app, path.join(screenshotsDir(test.info()), '614-engine-codex-turn.png'));
  });

  test("a question: the dock shows the CLI's options, the answer reaches the CLI through the sidecar, and the run finishes with it", async () => {
    test.setTimeout(TURN_MS + 180_000);
    const { app, window } = await launch('claude-code', 'ask-question-bridge');
    await recordFrames(window);
    await startTurn(window, bundledAgent('claude-code'), 'Ask me which colour I want');
    await approveRun(app, 'claude-code');
    const reply = window.getByRole('textbox', { name: 'Which colour do you want?' });
    await expect(reply).toBeVisible({ timeout: 90_000 });
    const ai = (await frames(window)).find((frame) => frame.t === 'ai');
    expect(ai).toMatchObject({ t: 'ai' });
    await window.getByRole('button', { name: /^Blue/ }).click();
    const all = await turnFrames(window, TURN_MS);
    expect(all.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
    await expect(reply).toBeHidden();
    expect(await rows(app, 'select status, reply from build_job_questions')).toEqual([{ status: 'answered', reply: 'Blue' }]);
    const { engine: byEngine } = await relayRoutes(app);
    expect(byEngine.some((route) => route.startsWith('POST /v1/runs/'))).toBe(true);
  });

  test('Stop while a question is open: the sidecar cancels the run, the runner withdraws the question and ends the CLI', async () => {
    test.setTimeout(TURN_MS + 180_000);
    const { app, window } = await launch('claude-code', 'ask-question-bridge');
    await recordFrames(window);
    await startTurn(window, bundledAgent('claude-code'), 'Ask me again, I will stop you');
    await approveRun(app, 'claude-code');
    const reply = window.getByRole('textbox', { name: 'Which colour do you want?' });
    await expect(reply).toBeVisible({ timeout: 90_000 });
    const jobId = await runningJob(app);
    expect(jobId).not.toBeNull();
    await window.getByTestId('run-request-stop').click();
    await expect(reply).toBeHidden({ timeout: 30_000 });
    await expect.poll(() => runningJob(app), { timeout: 30_000 }).toBeNull();
    expect(await rows(app, 'select status from build_jobs where id = ?', jobId)).toEqual([{ status: 'stopped' }]);
    expect(await rows(app, 'select status from build_job_questions where job_id = ?', jobId)).toEqual([{ status: 'withdrawn' }]);
    await expect(window.getByTestId('generate-button')).toBeVisible({ timeout: 30_000 });
  });

  test('a sidecar killed mid-turn is restarted, the run recovers from its checkpoint and its reply is written: no prompt is left without one', async () => {
    test.setTimeout(TURN_MS + 240_000);
    const { app, window } = await launch('codex', 'edit-files');
    await recordFrames(window);
    await startTurn(window, bundledAgent('codex'), 'Add another line to README.md');
    await approveRun(app, 'codex');
    await expect.poll(async () => (await frames(window)).some((frame) => frame.t === 'ac'), { timeout: 60_000 }).toBe(true);
    const { pid } = (await engineOf(app))!;
    process.kill(pid!, 'SIGKILL');
    await expect.poll(async () => (await engineOf(app))?.pid !== pid && (await engineOf(app))?.state.kind === 'ready', { timeout: 120_000 }).toBe(true);
    // The user messages of this profile all get their reply, the one the kill cut included.
    await expect.poll(() => {
      const messages = engineRows(profile, "select json_extract(body, '$.role') as role, json_extract(body, '$.messageId') as id, json_extract(body, '$.previousMessageId') as previous from items where account_id = 'local' and tbl = 'Message'");
      const answered = new Set(messages.filter((m) => m.role === 'assistant').map((m) => m.previous));
      return messages.filter((m) => m.role === 'user' && !answered.has(m.id)).length;
    }, { timeout: 120_000 }).toBe(0);
    expect(engineRows(profile, "select count(*) as n from runs where account_id = 'local'")[0].n).toBeGreaterThanOrEqual(4);
  });
});
