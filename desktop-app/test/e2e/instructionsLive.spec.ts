import { expect, Page, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { HOST_TOKEN_MARKER } from '../../src/facade/types';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { vendorGuard, VendorGuard } from '../security/vendorGuard';
import { closeApp, launchApp, LaunchedApp, screenshot, screenshotOnFailure, windowPresence, windowTitled } from './app';
import { contractProblems, facadeCalls, hasWebBuild, identityOf, launchLog, pageReady, recordFrames, rows, splashGone, startTurn, turnFrames, UNREACHABLE_API, WEB_BUILD, WEB_BUILD_HELP } from './webBuild';

/*
 * The Instructions page's live pass on this Mac (UA-550), hidden: the unpackaged app as `npm start`
 * would run it, the real Mac web build, our API origin a closed port, and the real Codex and
 * Claude Code signed in on this Mac. As This Mac: an instruction with a part, picked on its page
 * with Use in a new chat, then one short read-only run with each CLI, whose reply must begin with
 * the marker the instruction asks for; the Usage card lists both chats. Opt-in, never in CI:
 * E2E_INSTRUCTIONS_LIVE=1. Pictures go to E2E_INSTRUCTIONS_SHOTS, else the test's output folder.
 */

const LIVE_RUN = process.env.E2E_INSTRUCTIONS_LIVE === '1';
const RUN_MS = 6 * 60_000;
const AUTH = { Authorization: `Bearer ${HOST_TOKEN_MARKER}` };
const MARKER = 'MARKER-UA-547';
const AGENTS = {
  codex: { name: 'UA-550 Codex on gpt-5.6-sol', cli: 'codex', model: 'gpt-5.6-sol low', dialog: 'Run Codex?' },
  'claude-code': { name: 'UA-550 Claude Code on Haiku', cli: 'claude-code', model: 'haiku', dialog: 'Run Claude Code?' },
} as const;

function gitRepo(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-instr-live-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# UA-550 scratch\n\nA folder for two short read-only runs.\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

/** The streamed answer: the content frames of a turn, joined. */
function answerOf(all: Record<string, unknown>[]): string {
  return all.filter((frame) => frame.t === 'c' && typeof frame.v === 'string').map((frame) => frame.v as string).join('');
}

test.describe('The Instructions page on this Mac, live pass (UA-550)', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(!LIVE_RUN, 'set E2E_INSTRUCTIONS_LIVE=1 to run the real CLIs');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let guard: VendorGuard;
  let profile: string;
  let repo: string;
  let shots: string;
  let launched: LaunchedApp | undefined;
  const made = { instructionId: '', partId: '', agents: {} as Record<keyof typeof AGENTS, string>, conversations: [] as string[] };
  const app = () => launched!.app;
  const page = (): Page => launched!.window;
  const shot = async (name: string) => {
    test.info().annotations.push({ type: `${name} splash`, description: `${await splashGone(page())} ms` });
    return screenshot(app(), path.join(shots, `${name}.png`));
  };

  async function api(method: string, apiPath: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> | null }> {
    return page().evaluate(async ({ method, apiPath, body, auth }) => {
      const r = await fetch(`/api/v1${apiPath}`, { method, headers: { 'content-type': 'application/json', ...auth }, ...(body !== undefined && { body: JSON.stringify(body) }) });
      const text = await r.text();
      return { status: r.status, body: text ? JSON.parse(text) : null };
    }, { method, apiPath, body, auth: AUTH });
  }

  async function openInstruction(): Promise<void> {
    await page().goto(`${APP_SCHEME_ORIGIN}/instructions/${encodeURIComponent(made.instructionId)}`);
    await expect(page().getByTestId('instruction-main')).toContainText(MARKER, { timeout: 30_000 });
  }

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    guard = vendorGuard();
    shots = process.env.E2E_INSTRUCTIONS_SHOTS || test.info().outputPath('shots');
    fs.mkdirSync(shots, { recursive: true });
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-instr-live-profile-'));
    repo = gitRepo();
    launched = await launchApp({ userDataDir: profile, env: { GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: UNREACHABLE_API, GENFLOWLY_TEST_FOLDER: repo } });
    await pageReady(launched.window);
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
  });

  test.afterAll(async () => {
    test.setTimeout(150_000);
    await closeApp(launched?.app);
    launched = undefined;
    const log = path.join(profile, 'logs', 'runner.log');
    if (fs.existsSync(log)) fs.copyFileSync(log, test.info().outputPath('runner.log'));
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    expect(guard.changed()).toEqual([]);
  });

  test('1. as This Mac, hidden, an instruction with a part is made, committed and shown on its page', async () => {
    expect(await identityOf(app())).toEqual({ mode: 'local', user: { id: 'local', name: 'This Mac' } });
    expect(await windowPresence(app())).toEqual({ hidden: true, visible: false });
    const part = await api('POST', '/part', { name: 'Reply marker', text: `Begin your reply with ${MARKER}, then a space, then the answer.` });
    expect(part.status).toBe(200);
    made.partId = part.body!.id as string;
    const blocks = [{ type: 'text', text: 'You answer questions about this folder in one short sentence and change nothing.' }, { type: 'part', partId: made.partId, version: null }];
    const draft = await api('POST', '/instruction/draft', { name: 'UA-550 live check', blocks });
    made.instructionId = draft.body!.id as string;
    const current = await api('GET', `/versioning/instructions/${made.instructionId}/draft`);
    expect((await api('POST', `/versioning/instructions/${made.instructionId}/commit`, { rev: (current.body!.draft as { rev: number }).rev, message: 'Live check' })).body).toEqual({ version: 1 });
    await openInstruction();
    await expect(page().getByTestId('instruction-main')).toContainText('one short sentence');
    await shot('01-instruction-with-part');
    await page().goto(`${APP_SCHEME_ORIGIN}/instructions/parts/${encodeURIComponent(made.partId)}`);
    await expect(page().getByTestId('part-main')).toContainText(MARKER, { timeout: 30_000 });
    await shot('02-part-used-in');

    for (const [key, agent] of Object.entries(AGENTS) as [keyof typeof AGENTS, (typeof AGENTS)[keyof typeof AGENTS]][]) {
      const spec = `specVersion: 1
name: "${agent.name}"
category: code
steps:
  - { id: code, type: CODING_AGENT, name: "${agent.name}", config: { agent: ${agent.cli}, model: "${agent.model}", workspace: "{workspace}", max_level: read, time_limit_minutes: 5, input_template: "{original_query}", output_key: coding_result } }
routes:
  - { from: START, to: code }
  - { from: code, to: END }
`;
      const imported = await api('POST', '/agents/import', { spec });
      expect(imported.status, JSON.stringify(imported.body)).toBe(200);
      made.agents[key] = (imported.body!.agent as { graphId: string }).graphId;
    }
  });

  for (const key of Object.keys(AGENTS) as (keyof typeof AGENTS)[]) {
    test(`${key === 'codex' ? '2' : '3'}. a real ${key} run with the instruction picked by Use in a new chat: the reply begins with the marker`, async () => {
      test.setTimeout(RUN_MS + 60_000);
      const agent = AGENTS[key];
      await openInstruction();
      await page().getByTestId('instruction-use-in-chat').click();
      await expect(page()).toHaveURL(/\/build(\/)?$/, { timeout: 30_000 });
      await expect(page().getByTestId('agent-picker-select').locator(`option[value="${made.agents[key]}"]`)).toHaveCount(1, { timeout: 30_000 });
      await recordFrames(page());
      await startTurn(page(), made.agents[key], 'What is in README.md? Answer in one sentence and change nothing.');
      const dialog = await windowTitled(app(), agent.dialog, 60_000);
      const choice = dialog.locator('input[name=level][value=read]');
      if (await choice.count()) await choice.check();
      await dialog.getByRole('button', { name: 'Run' }).click();
      const all = await turnFrames(page(), RUN_MS);
      expect(contractProblems(all)).toEqual([]);
      expect(all.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
      const answer = answerOf(all);
      test.info().annotations.push({ type: `${key} reply`, description: answer.slice(0, 300) });
      expect(answer).toMatch(new RegExp(`^\\W*${MARKER}`));
      await expect(page()).toHaveURL(/\/build\/[^/?#]+$/, { timeout: 30_000 });
      made.conversations.push(decodeURIComponent(new URL(page().url()).pathname.split('/')[2]));
      const job = (await rows<{ agent: string; model: string; instruction_id: string; instruction_version: string; status: string }>(app(), 'select agent, model, instruction_id, instruction_version, status from build_jobs order by created_at desc limit 1'))[0];
      expect(job).toEqual({ agent: agent.cli, model: agent.model, instruction_id: made.instructionId, instruction_version: '1', status: 'finished' });
      const name = key === 'codex' ? '03-codex' : '04-claude-code';
      const activity = page().getByRole('button', { name: /agent activity/i });
      await expect(activity).toBeVisible();
      if ((await activity.getAttribute('aria-expanded')) === 'true') await activity.click();
      await expect(page().getByText(MARKER, { exact: false }).last()).toBeVisible();
      await shot(`${name}-reply-with-the-marker`);
      await activity.click();
      await expect(page().getByTestId('activity-panel')).toBeVisible();
      await shot(`${name}-thinking-panel`);
    });
  }

  test('4. the Usage card lists both chats, and nothing was refused or sent to our API', async () => {
    await openInstruction();
    const usage = await api('GET', `/instruction/${encodeURIComponent(made.instructionId)}/usage`);
    expect(usage.body).toMatchObject({ usageCount: 2 });
    expect(((usage.body!.conversations as { conversationId: string }[]) ?? []).map((c) => c.conversationId).sort()).toEqual([...made.conversations].sort());
    await expect(page().getByTestId('instruction-usage')).toContainText('chats used it', { timeout: 30_000 });
    await shot('05-usage-card');
    const calls = await facadeCalls(app());
    expect(calls.filter((call) => call.status >= 400 || call.class === 'forward')).toEqual([]);
    expect((await launchLog(app())).filter((line) => line.event === 'app scheme request refused')).toEqual([]);
  });
});
