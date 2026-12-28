import { expect, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { hostToken } from '../../src/facade/types';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { BuildStore } from '../../src/store/buildStore';
import { FakeServer } from '../fake-server/fakeServer';
import { vendorGuard, VendorGuard } from '../security/vendorGuard';
import { closeApp, launchApp, LaunchedApp, LIVE, screenshot, screenshotOnFailure, screenshotsDir, windowPresence } from './app';
import {
  approveRun, bundledAgent, contractProblems, conversationIdOf, facadeCalls, fakeCliEnv, frames, givenInstructions, hasWebBuild, identityOf, jobRunInput, launchLog, logLines, pageReady,
  recordFrames, rows, runningJob, splashGone, startTurn, turnFrames, UNREACHABLE_API, WEB_BUILD, WEB_BUILD_HELP,
  engineRows, facadeJson, pastFirstRun, suiteEngineEnv, WITH_ENGINE,
} from './webBuild';

/*
 * Offline-first Build (UA-466), CI mode: the real Mac web build served from the app scheme, our
 * API unreachable, the coding CLI the fake one. One profile through the suite, launched afresh
 * for each step, so what a relaunch keeps is checked as a person would see it. Every launch is
 * hidden; nothing of it is on screen.
 */

const TURN_MS = 90_000;
const LLM_AGENT_ID = 'cached-llm-agent';
const AUTH = { Authorization: `Bearer ${hostToken('local')}` };
const RENDERED = 'You are an analyst. MARKER-UA-547\n\nCite every source.';

function gitRepo(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-ws-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

/** The step.coding events of a turn's frames, flattened: what the thinking panel was given. */
function codingEvents(all: Record<string, unknown>[]): Record<string, unknown>[] {
  return all.flatMap((frame) => {
    const v = frame.v as { type?: string; events?: Record<string, unknown>[] } | undefined;
    return frame.t === 'ac' && v?.type === 'step.coding' ? v.events ?? [] : [];
  });
}

test.describe('Offline-first Build (UA-466), CI mode', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(LIVE, 'CI mode only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let guard: VendorGuard;
  let profile: string;
  let repo: string;
  let launched: LaunchedApp | undefined;
  let conversationId = '';
  let landedOn = '';
  const instruction = { id: '', partId: '', conversationId: '' };

  test.beforeAll(() => {
    guard = vendorGuard();
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-offline-'));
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
    expect(guard.changed()).toEqual([]);
  });

  /** The app on the profile, our API unreachable unless `apiOrigin` says where it is. */
  async function launch(agent: 'codex' | 'claude-code', fixture: string, env: Record<string, string> = {}): Promise<LaunchedApp> {
    launched = await launchApp({ userDataDir: profile, env: { GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: UNREACHABLE_API, GENFLOWLY_TEST_FOLDER: repo, ...fakeCliEnv(agent, fixture), ...suiteEngineEnv(), ...env } });
    await pageReady(launched.window);
    await pastFirstRun(launched.app, launched.window);
    // Chat is the home as This Mac too (I-9 rule 39); these steps run in Build.
    await expect(launched.window).toHaveURL(/\/chat(\/[^/]*)?$/, { timeout: 30_000 });
    landedOn = new URL(launched.window.url()).pathname;
    await launched.window.goto(`${APP_SCHEME_ORIGIN}/build`);
    await pageReady(launched.window);
    return launched;
  }

  type FacadeCalls = Awaited<ReturnType<typeof facadeCalls>>;

  /** The calls that got no answer. One the engine couldn't answer while it started (503) has to be asked again, and answered. */
  function unanswered(calls: FacadeCalls): FacadeCalls {
    const answeredLater = ({ method, path }: FacadeCalls[number], at: number) => calls.slice(at + 1).some((call) => call.method === method && call.path === path && call.status < 400);
    return calls.filter((call, at) => call.status >= 400 && !(WITH_ENGINE && call.status === 503 && answeredLater(call, at)));
  }

  /** The facade refused nothing and the scheme refused nothing: no call answered 4xx or 5xx, no refused request. */
  async function expectNothingRefused(app: LaunchedApp['app']): Promise<void> {
    const calls = await facadeCalls(app);
    expect(calls.length).toBeGreaterThan(0);
    expect(unanswered(calls)).toEqual([]);
    expect((await launchLog(app)).filter((line) => line.event === 'app scheme request refused')).toEqual([]);
  }

  test('Build opens as This Mac with the network gone, and a Codex run from the composer streams to the thinking panel within the contract', async () => {
    test.setTimeout(TURN_MS + 60_000);
    const { app, window } = await launch('codex', 'edit-files');
    // Chromium's network is cut as well, so nothing but the app scheme can be reached; the scheme still answers.
    await app.evaluate(({ session }) => session.defaultSession.enableNetworkEmulation({ offline: true }));
    expect(await window.evaluate(async () => (await fetch('/api/v1/profile', { headers: { Authorization: 'Bearer host-identity.local' } })).status)).toBe(200);
    expect(await identityOf(app)).toEqual({ mode: 'local', user: { id: 'local', name: 'This Mac' } });
    expect(landedOn).toBe('/chat');
    expect(new URL(window.url()).pathname).toBe('/build');
    expect(await windowPresence(app)).toEqual({ hidden: true, visible: false });
    await expect(window.getByTestId('runs-on-host')).toContainText('on this Mac');
    await expect(window.getByTestId('agent-picker-select').locator('option')).toHaveCount(3);
    await screenshot(app, path.join(screenshotsDir(test.info()), '31-offline-build-this-mac.png'));

    await recordFrames(window);
    const started = Date.now();
    await startTurn(window, bundledAgent('codex'), 'Add a line to README.md');
    await approveRun(app, 'codex');
    const all = await turnFrames(window, TURN_MS);
    const tookMs = Date.now() - started;
    expect(contractProblems(all)).toEqual([]);
    expect(all[0]).toMatchObject({ t: 'run', s: 0 });
    expect(all.at(-1)).toEqual({ t: 'done', status: 'ok', s: expect.any(Number) });
    // Numbered from 0 with no gap; the done frame repeats the last number, as the proxy's does. The sidecar's are its run events' seqs, in order.
    const seqs = all.slice(0, -1).map((frame) => Number(frame.s));
    if (WITH_ENGINE) expect(seqs.every((s, i) => i === 0 || s > seqs[i - 1])).toBe(true);
    else expect(seqs).toEqual(all.slice(0, -1).map((_, i) => i));
    expect(all.at(-1)!.s).toBe(WITH_ENGINE ? seqs.at(-1) : all.length - 2);
    const events = codingEvents(all);
    // The runner's phase events are the orchestrator's; the sidecar relays the CLI's events.
    expect(events.map((event) => event.type)).toEqual(expect.arrayContaining([...(WITH_ENGINE ? [] : ['phase']), 'message', 'file_edit', 'usage', 'final']));
    expect(all.some((frame) => frame.t === 'c' && String(frame.v).startsWith('Appended the line'))).toBe(true);
    conversationId = await conversationIdOf(window);

    // The page: the answer, and the thinking panel with the run's one step.
    await expect(window.getByText('Appended the line; run', { exact: false })).toBeVisible();
    const activity = window.getByRole('button', { name: /agent activity/i });
    await expect(activity).toContainText('1 step');
    await activity.click();
    await expect(window.getByTestId('activity-panel')).toBeVisible();
    await expect(window.getByTestId('thinking-step').first()).toBeVisible();
    await expect(window.getByTestId('activity-panel')).toContainText('changed 1 file');
    // The step reads as the server's does: the agent, no id and no key this Mac files the chat's folder under (UA-555).
    await expect(window.getByTestId('thinking-step').first()).toContainText('Codex');
    const panelText = await window.getByTestId('activity-panel').innerText();
    expect(panelText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(panelText).not.toMatch(/\b(chat|agent):/);
    await screenshot(app, path.join(screenshotsDir(test.info()), '31-offline-codex-turn.png'));

    // The Mac: the edit landed, the job record is finished, and nothing was refused.
    expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).toContain('Hello from the spike.');
    expect(await rows(app, 'select status, exit_status, account_id from build_jobs')).toEqual([{ status: 'finished', exit_status: 0, account_id: 'local' }]);
    expect(WITH_ENGINE
      ? engineRows(profile, "select pk as id, account_id from items where tbl = 'Conversation'")
      : await rows(app, 'select id, account_id from build_conversations')).toEqual([{ id: conversationId, account_id: 'local' }]);
    await expectNothingRefused(app);
    test.info().annotations.push({ type: 'turn', description: `${tookMs} ms from Generate to done, ${all.length} frames` });
  });

  test('the conversation survives a relaunch of the app', async () => {
    test.setTimeout(90_000);
    const { app, window } = await launch('codex', 'edit-files');
    const item = window.getByRole('button', { name: /Add a line to README\.md/ }).first();
    await expect(item).toBeVisible({ timeout: 30_000 });
    await item.click();
    await expect(window).toHaveURL(new RegExp(`/build/${conversationId}$`));
    await expect(window.getByText('Appended the line; run', { exact: false })).toBeVisible();
    expect(WITH_ENGINE
      ? engineRows(profile, "select count(*) as n from items where tbl = 'Message' and json_extract(body, '$.conversationId') = ?", conversationId)
      : await rows(app, 'select count(*) as n from build_messages where conversation_id = ?', conversationId)).toEqual([{ n: 2 }]);
    await expectNothingRefused(app);
  });

  test('a run stored before UA-555, its step naming the chat\'s folder key, reads as a new one: the panel names the agent alone', async () => {
    test.skip(WITH_ENGINE, 'seeds the Build store after the first launch: the sidecar imported it once, at that launch');
    test.setTimeout(90_000);
    // The first run, copied as the Mac stored it before UA-555: its step's start naming the chat's folder key.
    const seedOldRun = (): string => {
      const store = new BuildStore(path.join(profile, 'agent-data', 'index.sqlite'));
      try {
        const [prompt, reply] = store.messages('local', conversationId);
        const old = store.createConversation('local', { title: 'An old run' });
        const oldLog = (JSON.parse(reply.activityJson!) as Record<string, unknown>[]).map((e) => (e.type === 'step.start' ? { ...e, workspace: `chat:${old.id}` } : e));
        const asked = store.appendMessage('local', { conversationId: old.id, role: 'user', content: prompt.content });
        store.appendMessage('local', { conversationId: old.id, role: 'assistant', content: reply.content, previousMessageId: asked.id, aiVendor: reply.aiVendor, model: reply.model, activityJson: JSON.stringify(oldLog) });
        return old.id;
      } finally {
        store.close();
      }
    };
    const oldId = seedOldRun();
    const { app, window } = await launch('codex', 'edit-files');
    await window.goto(`${APP_SCHEME_ORIGIN}/build/${encodeURIComponent(oldId)}`);
    const activity = window.getByRole('button', { name: /agent activity/i });
    await expect(activity).toBeVisible({ timeout: 30_000 });
    if ((await activity.getAttribute('aria-expanded')) !== 'true') await activity.click();
    await expect(window.getByTestId('thinking-step').first()).toContainText('Codex', { timeout: 30_000 });
    const panelText = await window.getByTestId('activity-panel').innerText();
    expect(panelText).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    expect(panelText).not.toMatch(/\b(chat|agent):/);
    await splashGone(window);
    await screenshot(app, path.join(screenshotsDir(test.info()), '31-offline-old-run-panel.png'));
    expect(JSON.stringify(await rows(app, 'select activity_json from build_messages where conversation_id = ? and role = ?', oldId, 'assistant'))).toContain(`chat:${oldId}`);
  });

  test('a job the relaunch cut off is shown as disconnected', async () => {
    test.setTimeout(TURN_MS + 90_000);
    const first = await launch('codex', 'stopped');
    await recordFrames(first.window);
    await startTurn(first.window, bundledAgent('codex'), 'Keep going until I stop you');
    await approveRun(first.app, 'codex');
    // The orchestrator's frames say the job started; the sidecar's carry the CLI's events only, so the runner is asked.
    if (WITH_ENGINE) await expect.poll(() => runningJob(first.app), { timeout: 60_000 }).not.toBeNull();
    else await expect.poll(async () => (await frames(first.window)).some((frame) => JSON.stringify(frame).includes('"phase":"started"')), { timeout: 60_000 }).toBe(true);
    const jobId = await runningJob(first.app);
    expect(jobId).not.toBeNull();
    // The page moves to the conversation's address only once the turn ends; mid-run the record names it.
    const [{ conversation_id: cutId }] = await rows<{ conversation_id: string }>(first.app, 'select conversation_id from build_jobs where id = ?', jobId);
    expect(cutId).not.toBe(conversationId);
    // The app dies mid-run, CLI and all, as a crash or a forced quit ends it.
    const child = first.app.process();
    process.kill(-child.pid!, 'SIGKILL');
    await expect.poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 15_000 }).toBe(true);
    launched = undefined;

    const { app, window } = await launch('codex', 'stopped');
    expect(await rows(app, 'select status, error_code from build_jobs where id = ?', jobId)).toEqual([{ status: 'failed', error_code: 'CODING_AGENT_DISCONNECTED' }]);
    expect(await rows(app, 'select count(*) as n from build_job_questions where job_id = ? and status = ?', jobId, 'open')).toEqual([{ n: 0 }]);
    expect((await logLines(app)).some((line) => line.event === 'cut-off jobs closed' && String(line.jobs).includes(jobId!))).toBe(true);
    // The record the page reads for the run says so too.
    const record = await window.evaluate(async (id) => (await fetch(`/api/v1/coding-jobs/${id}`, { headers: { Authorization: 'Bearer host-identity.local' } })).json(), jobId);
    expect(record).toMatchObject({ job: { jobId, status: 'failed', errorCode: 'CODING_AGENT_DISCONNECTED', conversationId: cutId } });
    // The conversation keeps the prompt; the reply the crash cut off was never written, so the page says no response was generated.
    await window.goto(`${APP_SCHEME_ORIGIN}/build/${cutId}`);
    await expect(window.getByText('Keep going until I stop you').first()).toBeVisible({ timeout: 30_000 });
    // The sidecar recovers the run at the relaunch, and its step ends with the job's code: the reply card says so.
    if (WITH_ENGINE) await expect(window.getByRole('alert')).toContainText('The Mac app stopped responding while the coding agent worked.');
    else await expect(window.getByText('No responses were generated')).toBeVisible();
    await screenshot(app, path.join(screenshotsDir(test.info()), '31-offline-disconnected.png'));
    expect(await runningJob(app)).toBeNull();
  });

  test('an agent with an LLM step is refused with the translated text, from the editor and from the composer', async () => {
    test.skip(WITH_ENGINE, 'the sidecar runs every step kind as This Mac (UA-618)');
    test.setTimeout(90_000);
    // Placed in the store as sync would cache an account's agent: the editor refuses to make one here.
    const store = new BuildStore(path.join(profile, 'agent-data', 'index.sqlite'));
    try {
      store.putAgent('local', {
        id: LLM_AGENT_ID,
        origin: 'account',
        spec: {
          graphId: LLM_AGENT_ID, name: 'Review then answer', isDefault: false, isSystem: false, category: 'CODE', entryPoint: 'code', maxIterations: 1,
          edges: JSON.stringify({ edges: [{ from: 'code', to: 'answer' }, { from: 'answer', to: '__end__' }] }),
          nodes: [
            { nodeId: 'code', nodeType: 'CODING_AGENT', name: 'Look around', config: JSON.stringify({ agent: 'codex', workspace: 'demo', max_level: 'read', time_limit_minutes: 5, input_template: '{original_query}', output_key: 'code_report' }) },
            { nodeId: 'answer', nodeType: 'RESPONSE_GENERATOR', name: 'Answer', config: JSON.stringify({ output_key: 'generated_response', input_template: '{code_report}' }) },
          ],
        },
      });
    } finally {
      store.close();
    }
    const { app, window } = await launch('codex', 'happy-path');
    const created = await window.evaluate(async () => {
      const r = await fetch('/api/v1/agents/graph', {
        method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer host-identity.local' },
        body: JSON.stringify({ name: 'Chat helper', category: 'CODE', entryPoint: 'a', edges: JSON.stringify({ edges: [{ from: 'a', to: '__end__' }] }), maxIterations: 1, nodes: [{ tempId: 'a', nodeType: 'RESPONSE_GENERATOR', name: 'Answer', config: '{}' }] }),
      });
      return { status: r.status, body: await r.json() as { code?: string; params?: Record<string, string> } };
    });
    expect(created.status).toBe(403);
    expect(created.body).toMatchObject({ code: 'LOGIN_REQUIRED', params: { feature: 'steps' } });
    expect(await rows(app, 'select count(*) as n from build_agents')).toEqual([{ n: 1 }]);

    await expect(window.getByTestId('agent-picker-select').locator(`option[value="${LLM_AGENT_ID}"]`)).toHaveCount(1, { timeout: 30_000 });
    await recordFrames(window);
    await startTurn(window, LLM_AGENT_ID, 'Review this folder');
    await expect(window.getByText('Sign in to use agents with LLM steps.')).toBeVisible({ timeout: 30_000 });
    await screenshot(app, path.join(screenshotsDir(test.info()), '31-offline-llm-step-refused.png'));
    const refused = (await frames(window)).find((frame) => frame.t === 'done');
    expect(refused).toMatchObject({ t: 'done', status: 'error', c: 'LOGIN_REQUIRED', p: { feature: 'steps' } });
    expect(app.windows().length).toBe(1);
    expect(await rows(app, 'select count(*) as n from build_jobs')).toEqual([{ n: 2 }]);
    // Only the refusal was refused: a 401 that names the feature, on the generate route alone.
    const calls = await facadeCalls(app);
    expect(calls.filter((call) => call.status >= 400).map((call) => [call.path, call.status])).toEqual([['/v1/agents/graph', 403], ['/v1/generate-text-stream', 401]]);
  });

  test("a question: the dock shows the CLI's options, the answer reaches the CLI, and the run finishes with it", async () => {
    test.setTimeout(TURN_MS + 60_000);
    const { app, window } = await launch('claude-code', 'ask-question-bridge');
    await recordFrames(window);
    await startTurn(window, bundledAgent('claude-code'), 'Ask me which colour I want');
    await approveRun(app, 'claude-code');
    // The question takes the composer's place: its options as buttons, a reply box, Stop.
    const reply = window.getByRole('textbox', { name: 'Which colour do you want?' });
    await expect(reply).toBeVisible({ timeout: 60_000 });
    await expect(window.getByRole('button', { name: /^Red/ })).toBeVisible();
    await expect(window.getByRole('button', { name: /^Blue/ })).toBeVisible();
    await expect(window.getByTestId('run-request-stop')).toBeVisible();
    const ai = (await frames(window)).find((frame) => frame.t === 'ai');
    expect(ai).toMatchObject({ t: 'ai', v: { type: 'coding_question', prompt: 'Which colour do you want?', options: [{ label: 'Red' }, { label: 'Blue' }] } });
    await screenshot(app, path.join(screenshotsDir(test.info()), '31-offline-question-dock.png'));
    // Picking an option sends it.
    await window.getByRole('button', { name: /^Blue/ }).click();
    const all = await turnFrames(window, TURN_MS);
    expect(contractProblems(all)).toEqual([]);
    expect(all.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
    await expect(reply).toBeHidden();
    await expect(window.getByText('COLOUR=Blue')).toBeVisible();
    // The answer went to the CLI as the prompt tool's reply: the question is answered in the record, and the CLI's call ended with it.
    expect(await rows(app, 'select status, reply from build_job_questions')).toEqual([{ status: 'answered', reply: 'Blue' }]);
    const log = await logLines(app);
    expect(log.some((line) => line.event === 'question asked')).toBe(true);
    expect(log.some((line) => line.event === 'question answered')).toBe(true);
    expect(await rows(app, 'select status from build_jobs order by created_at desc limit 1')).toEqual([{ status: 'finished' }]);
    await expectNothingRefused(app);
  });

  test('Stop while a question is open closes it: the dock goes, the question is withdrawn, the CLI ends', async () => {
    test.setTimeout(TURN_MS + 60_000);
    const { app, window } = await launch('claude-code', 'ask-question-bridge');
    await recordFrames(window);
    await startTurn(window, bundledAgent('claude-code'), 'Ask me again, I will stop you');
    await approveRun(app, 'claude-code');
    const reply = window.getByRole('textbox', { name: 'Which colour do you want?' });
    await expect(reply).toBeVisible({ timeout: 60_000 });
    const jobId = await runningJob(app);
    expect(jobId).not.toBeNull();
    await window.getByTestId('run-request-stop').click();
    await expect(reply).toBeHidden({ timeout: 15_000 });
    await expect.poll(() => runningJob(app), { timeout: 15_000 }).toBeNull();
    expect(await rows(app, 'select status from build_job_questions where job_id = ?', jobId)).toEqual([{ status: 'withdrawn' }]);
    expect(await rows(app, 'select status from build_jobs where id = ?', jobId)).toEqual([{ status: 'stopped' }]);
    // Stop ends the page's stream as well, so the composer is back for the next turn.
    await expect(window.getByTestId('generate-button')).toBeVisible({ timeout: 15_000 });
    expect((await frames(window)).some((frame) => frame.t === 'ai')).toBe(true);
  });

  test('as This Mac with the network gone: an instruction with a part, picked on its page with Use in a new chat; the Build turn hands the CLI its rendered text (UA-550)', async () => {
    test.skip(WITH_ENGINE, "the sidecar's Coding agent step hands the job no instruction text yet: the CLI isn't given it (UA-614, open)");
    test.setTimeout(TURN_MS + 60_000);
    const record = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-cli-input-')), 'starts.jsonl');
    try {
      const { app, window } = await launch('codex', 'happy-path', { FAKE_CLI_RECORD_INPUT: record });
      await app.evaluate(({ session }) => session.defaultSession.enableNetworkEmulation({ offline: true }));
      const made = await window.evaluate(async (auth) => {
        const api = async (method: string, apiPath: string, body?: unknown) => {
          const r = await fetch(`/api/v1${apiPath}`, { method, headers: { 'content-type': 'application/json', ...auth }, ...(body !== undefined && { body: JSON.stringify(body) }) });
          const text = await r.text();
          return { status: r.status, body: text ? JSON.parse(text) : null };
        };
        const part = await api('POST', '/part', { name: 'Citations', text: 'Cite every source.' });
        const blocks = [{ type: 'text', text: 'You are an analyst. MARKER-UA-547' }, { type: 'part', partId: part.body.id, version: null }];
        const draft = await api('POST', '/instruction/draft', { name: 'Analyst', blocks });
        const current = await api('GET', `/versioning/instructions/${draft.body.id}/draft`);
        const commit = await api('POST', `/versioning/instructions/${draft.body.id}/commit`, { rev: current.body.draft.rev });
        return { partId: part.body.id as string, id: draft.body.id as string, statuses: [part.status, draft.status, current.status, commit.status] };
      }, AUTH);
      expect(made.statuses).toEqual([200, 200, 200, 200]);
      instruction.id = made.id;
      instruction.partId = made.partId;

      await window.goto(`${APP_SCHEME_ORIGIN}/instructions/${encodeURIComponent(made.id)}`);
      await expect(window.getByTestId('instructions-page')).toBeVisible({ timeout: 30_000 });
      await expect(window.getByTestId('instruction-main')).toContainText('Cite every source.', { timeout: 30_000 });
      test.info().annotations.push({ type: 'splash', description: `${await splashGone(window)} ms after the instruction's page showed` });
      await screenshot(app, path.join(screenshotsDir(test.info()), '32-offline-instruction-with-part.png'));
      await window.getByTestId('instruction-use-in-chat').click();
      await expect(window).toHaveURL(/\/chat(\/)?$/, { timeout: 30_000 });
      // The pick is kept for the account, so Build opened afresh starts with it.
      await window.goto(`${APP_SCHEME_ORIGIN}/build`);
      await pageReady(window);

      await recordFrames(window);
      const prompt = 'Review the README with the analyst';
      await startTurn(window, bundledAgent('codex'), prompt);
      await approveRun(app, 'codex');
      const all = await turnFrames(window, TURN_MS);
      expect(contractProblems(all)).toEqual([]);
      expect(all.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
      instruction.conversationId = await conversationIdOf(window);

      expect(givenInstructions('codex', jobRunInput(record, prompt))).toContain(RENDERED);
      expect(WITH_ENGINE
        ? engineRows(profile, "select json_extract(body, '$.instructionId') as instruction_id, cast(json_extract(body, '$.instructionVersion') as text) as instruction_version from items where tbl = 'Message' and json_extract(body, '$.conversationId') = ? and json_extract(body, '$.role') = 'user'", instruction.conversationId)
        : await rows(app, `select instruction_id, instruction_version from build_messages where conversation_id = ? and role = 'user'`, instruction.conversationId)).toEqual([{ instruction_id: made.id, instruction_version: '1' }]);
      expect(await rows(app, 'select instruction_id, instruction_version, account_id from build_jobs where instruction_id is not null')).toEqual([{ instruction_id: made.id, instruction_version: '1', account_id: 'local' }]);
      await screenshot(app, path.join(screenshotsDir(test.info()), '32-offline-turn-with-instruction.png'));
      await expectNothingRefused(app);
    } finally {
      fs.rmSync(path.dirname(record), { recursive: true, force: true });
    }
  });

  test('after a relaunch the instruction and its part are there, and the Usage card lists the chat (UA-550)', async () => {
    test.skip(WITH_ENGINE, "the sidecar's Coding agent step hands the job no instruction text yet: the CLI isn't given it (UA-614, open)");
    test.setTimeout(90_000);
    const { app, window } = await launch('codex', 'happy-path');
    await window.goto(`${APP_SCHEME_ORIGIN}/instructions/${encodeURIComponent(instruction.id)}`);
    await expect(window.getByTestId('instruction-main')).toContainText('You are an analyst. MARKER-UA-547', { timeout: 30_000 });
    await expect(window.getByTestId('instruction-main')).toContainText('Cite every source.');
    const usage = await window.evaluate(async ({ auth, id }) => (await fetch(`/api/v1/instruction/${encodeURIComponent(id)}/usage`, { headers: auth })).json() as Promise<{ usageCount: number; conversations: { conversationId: string; title: string | null }[] }>, { auth: AUTH, id: instruction.id });
    expect(usage).toMatchObject({ usageCount: 1, conversations: [{ conversationId: instruction.conversationId }] });
    const card = window.getByTestId('instruction-usage');
    await expect(card).toContainText('chats used it', { timeout: 30_000 });
    await expect(card).toContainText('1');
    if (usage.conversations[0].title) await expect(card).toContainText(usage.conversations[0].title);
    await splashGone(window);
    await screenshot(app, path.join(screenshotsDir(test.info()), '32-offline-instruction-usage.png'));
    if (WITH_ENGINE) {
      const listed = await facadeJson<{ instructions: { instructionId: string; version: number }[] }>(app, 'GET', '/api/v1/instructions');
      expect(listed.body.instructions.map((i) => [i.instructionId, Number(i.version)])).toEqual([[instruction.id, 1]]);
      const parts = await facadeJson<{ parts: { partId: string }[] }>(app, 'GET', '/api/v1/parts');
      expect(parts.body.parts.map((p) => p.partId)).toEqual([instruction.partId]);
    } else {
      expect(await rows(app, 'select id, version, account_id from build_instructions')).toEqual([{ id: instruction.id, version: 1, account_id: 'local' }]);
      expect(await rows(app, 'select id, account_id from build_parts')).toEqual([{ id: instruction.partId, account_id: 'local' }]);
    }
    await expectNothingRefused(app);
  });

  test('back online, the only outbound request is the update feed; the whole turn leaves no refused call in the facade log', async () => {
    test.setTimeout(TURN_MS + 60_000);
    const server = await new FakeServer().start();
    try {
      const { app, window } = await launch('codex', 'happy-path', { GENFLOWLY_API_ORIGIN: server.url, GENFLOWLY_TEST_UPDATE_DELAY_MS: '500' });
      await recordFrames(window);
      await startTurn(window, bundledAgent('codex'), 'Say hello');
      await approveRun(app, 'codex');
      const all = await turnFrames(window, TURN_MS);
      expect(contractProblems(all)).toEqual([]);
      expect(all.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
      await expect.poll(() => server.requestsTo('/api/v1/desktop/releases').length, { timeout: 15_000 }).toBeGreaterThan(0);
      expect([...new Set(server.requests.map((request) => request.path))]).toEqual(['/api/v1/desktop/releases']);
      for (const feed of server.requestsTo('/api/v1/desktop/releases')) expect(feed.headers.authorization).toBeUndefined();
      // Every call of the turn was answered here (by the sidecar, or by the app for what it leaves to it), none forwarded, none refused.
      const here = WITH_ENGINE ? ['engine', 'local'] : ['local'];
      const calls = await facadeCalls(app);
      expect(calls.filter((call) => !here.includes(call.class))).toEqual([]);
      expect(unanswered(calls)).toEqual([]);
      expect((await launchLog(app)).filter((line) => line.event === 'app scheme request refused')).toEqual([]);
    } finally {
      await closeApp(launched?.app);
      launched = undefined;
      await server.stop();
    }
  });
});
