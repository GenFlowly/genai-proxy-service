import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { APP_ORIGINS } from '../../src/main/config';
import { launchApp, LaunchedApp, LIVE, LIVE_PROFILE_DIR, runnerState, screenshotOnFailure, windowTitled } from './app';

const WEB = APP_ORIGINS.local[0];
const API = new URL(process.env.E2E_API_ORIGIN ?? 'http://localhost:8083').origin;
type Listed = { conversationId: string };

function apiOf(window: Page) {
  return (method: string, apiPath: string, body?: object) =>
    window.evaluate(async ({ api, method, apiPath, body }) => {
      let token = '';
      for (const [key, value] of Object.entries(localStorage)) {
        if (key.includes('auth0spajs') && !key.includes('@@user@@')) token = JSON.parse(value).body?.access_token ?? token;
      }
      const reply = await fetch(`${api}/api/v1${apiPath}`, {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
      });
      const text = await reply.text();
      return { status: reply.status, body: text ? JSON.parse(text) : null };
    }, { api: API, method, apiPath, body });
}
type Api = ReturnType<typeof apiOf>;

async function keepScreenshot(page: Page, name: string): Promise<void> {
  if (process.env.E2E_SHOT_DIR) await page.screenshot({ path: path.join(process.env.E2E_SHOT_DIR, `${name}.png`) });
}

function homeRepo(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), 'p24-e2e-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n\nA tiny project for testing. Its tests need DynamoDB Local on port 8009, started with `make dynamo`.\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

async function openAiDock(window: Page): Promise<void> {
  const open = window.getByTestId('ai-dock');
  const strip = window.getByTestId('ai-dock-strip');
  await expect(open.or(strip)).toBeVisible({ timeout: 30_000 });
  if (await strip.isVisible()) await window.getByTestId('ai-dock-expand').click();
  await expect(open).toBeVisible();
}

/**
 * UA-404: the review switch on Settings › Mac app › Coding agents, a Claude Code run on Build followed by its review
 * pass, and both listed under Mac app › Conversations with the runs-only filter. Against the dev API with the real
 * Claude Code; everything the test makes it removes, and the switch goes back to off.
 */
test.describe('Review each run for learnings, live mode', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(!LIVE, 'set E2E_TARGET=local');
  test.skip(LIVE && !fs.existsSync(LIVE_PROFILE_DIR), `sign in once with \`npm run e2e:profile\` (${LIVE_PROFILE_DIR})`);

  const AGENT_NAME = 'UA-404 e2e review agent';
  const WORKSPACE = 'ua404-review-sandbox';
  const NANO = '{ vendor: OPENAI, model: gpt-5.4-nano }';
  const codeWord = `otter${Date.now().toString(36)}`;

  let launched: LaunchedApp | undefined;
  let api: Api;
  let folder = '';
  const made: { agentId?: string; conversationId?: string } = {};
  let previousCodeAgentId: string | undefined;
  const app = (): ElectronApplication => launched!.app;
  const page = (): Page => launched!.window;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    folder = homeRepo();
    launched = await launchApp({ userDataDir: LIVE_PROFILE_DIR, env: { GENFLOWLY_API_ORIGIN: API, GENFLOWLY_TEST_FOLDER: folder } });
    await expect(page().getByTestId('chat-sidebar').or(page().getByTestId('chat-sidebar-rail'))).toBeVisible({ timeout: 30_000 });
    api = apiOf(page());
    await expect.poll(async () => (await api('GET', '/agents')).status, { timeout: 15_000 }).toBe(200);
    const onboard = page().waitForResponse((reply) => reply.url() === `${API}/api/v1/onboard` && reply.request().method() === 'POST', { timeout: 30_000 });
    await page().reload();
    previousCodeAgentId = ((await (await onboard).json()).aiConfigPreferences?.preferredCodeAgentId as string | undefined) ?? '';
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
  });

  test.afterAll(async () => {
    test.setTimeout(120_000);
    const left: string[] = [];
    try {
      if (launched) {
        if (!page().url().startsWith(WEB)) await page().goto(`${WEB}/chat`);
        await page().evaluate(() => (window as unknown as { unbiaseCode: { setReviewRuns(on: boolean): Promise<boolean> } }).unbiaseCode.setReviewRuns(false));
        const remove = async (what: string, method: string, apiPath: string, body?: object) => {
          const reply = await api(method, apiPath, body).catch((error: Error) => ({ status: 0, body: error.message }));
          if (reply.status >= 300) left.push(`${what}: ${reply.status}`);
        };
        const started = ((await api('GET', '/conversations?space=build&pageSize=50')).body?.conversations ?? []) as Listed[];
        const own = new Set(made.conversationId ? [made.conversationId] : []);
        for (const chat of started) {
          const first = (await api('GET', `/chat?conversationId=${encodeURIComponent(chat.conversationId)}`)).body?.promptAndResponseList?.[0];
          if (JSON.stringify(first?.prompt ?? '').includes(codeWord)) own.add(chat.conversationId);
        }
        for (const id of own) await remove('conversation', 'DELETE', `/conversation/${encodeURIComponent(id)}`);
        if (made.agentId) await remove('agent', 'DELETE', `/agents/${made.agentId}`);
        if (previousCodeAgentId !== undefined) await remove('Build pick', 'POST', '/save-ai-config', { aiConfigPreferences: { preferredCodeAgentId: previousCodeAgentId } });
        const workspaces = () => app().evaluate(() => (globalThis as unknown as { __unbiaseRunner: { workspaces(): { name: string }[] } })
          .__unbiaseRunner.workspaces().map((w) => w.name));
        if ((await workspaces()).includes(WORKSPACE)) {
          await page().goto(`${WEB}/settings/mac-app/folders`);
          await page().getByTestId(`mac-folder-forget-${WORKSPACE}`).click();
          await expect.poll(workspaces).not.toContain(WORKSPACE);
        }
        await launched.app.close();
      }
    } finally {
      if (folder) fs.rmSync(folder, { recursive: true, force: true });
      expect(left, 'everything the test made was removed').toEqual([]);
    }
  });

  test('1. the switch on the Coding agents page says where the usage happens, and turns on', async () => {
    await page().goto(`${WEB}/settings/mac-app/coding`);
    const card = page().getByTestId('coding-review');
    await expect(card).toBeVisible({ timeout: 30_000 });
    await expect(page().getByTestId('coding-review-usage')).toContainText('Nothing is billed through Unbiase AI');
    const toggle = page().getByTestId('coding-review-toggle');
    if (await toggle.isChecked()) await toggle.click();
    await expect(toggle).not.toBeChecked();
    await toggle.click();
    await expect(toggle).toBeChecked({ timeout: 10_000 });
    await keepScreenshot(page(), '18-review-switch-on');
    expect(await page().evaluate(() => (window as unknown as { unbiaseCode: { reviewRuns(): Promise<boolean> } }).unbiaseCode.reviewRuns())).toBe(true);
  });

  test('2. a Claude Code run on Build is followed by its review, and both are listed under Conversations', async () => {
    test.setTimeout(480_000);
    const spec = `specVersion: 1
name: "${AGENT_NAME}"
category: code
steps:
  - { id: code, type: CODING_AGENT, name: Look around, config: { agent: claude-code, model: haiku, workspace: ${WORKSPACE}, max_level: read, time_limit_minutes: 5, input_template: "{original_query}", output_key: code_report } }
  - { id: answer, type: RESPONSE_GENERATOR, name: Answer, config: { output_key: generated_response, input_template: "Repeat this report word for word:\\n{code_report}", model_preference: ${NANO} } }
routes:
  - { from: START, to: code }
  - { from: code, to: answer }
  - { from: answer, to: END }
`;
    const imported = await api('POST', '/agents/import', { spec });
    expect(imported, JSON.stringify(imported)).toMatchObject({ status: 200 });
    made.agentId = imported.body.agent.graphId as string;

    await page().goto(`${WEB}/build`);
    await openAiDock(page());
    const picker = page().getByTestId('agent-picker-select');
    await expect(picker.locator(`option[value="${made.agentId}"]`)).toHaveCount(1, { timeout: 30_000 });
    await picker.selectOption(made.agentId!);
    await expect.poll(async () => (await runnerState(app())).kind, { timeout: 30_000 }).toBe('connected');

    await page().getByRole('textbox').fill(`Read README.md and tell me in one line what the tests need before they run. The code word is ${codeWord}.`);
    await page().getByRole('button', { name: 'Generate' }).click();
    const dialog = await windowTitled(app(), 'Run Claude Code?', 120_000);
    await dialog.locator('input[name=level][value=read]').check();
    await dialog.locator('input[name=remember][value=run]').check();
    await dialog.getByRole('button', { name: 'Run' }).click();

    await expect(page()).toHaveURL(new RegExp(`^${WEB}/build/[^/?#]+$`), { timeout: 300_000 });
    made.conversationId = decodeURIComponent(new URL(page().url()).pathname.split('/')[2]);

    // The review runs after the reply; the Mac's record of it appears when it ends. It is read from Settings, as the page reads it (UA-719).
    await page().goto(`${WEB}/settings/mac-app/conversations`);
    const runs = async () => page().evaluate(async (workspace) => {
      const bridge = (window as unknown as { unbiaseCode: { agentDataSummary(): Promise<{ workspaces: { id: string; names: string[] }[] }>; importedConversations(q: object): Promise<{ items: { id: string; title: string; vendor: string }[] }> } }).unbiaseCode;
      const summary = await bridge.agentDataSummary();
      const record = summary.workspaces.find((w) => w.names.includes(workspace));
      if (!record) return [];
      return (await bridge.importedConversations({ folderId: record.id, vendor: 'unbiase', limit: 20 })).items.map((c) => c.title);
    }, WORKSPACE);
    await expect.poll(runs, { timeout: 300_000, intervals: [3_000] }).toEqual(expect.arrayContaining([expect.stringMatching(/^Review: /)]));
    const titles = await runs();
    console.log(`RUNS RECORDED: ${JSON.stringify(titles)}`);
    expect(titles.filter((t) => !t.startsWith('Review: '))).toHaveLength(1);

    // On the page: Only runs by Unbiase Code shows the run and its review, nothing imported.
    await page().goto(`${WEB}/settings/mac-app/conversations`);
    await expect(page().getByTestId('imported-list')).toBeVisible({ timeout: 30_000 });
    await page().getByTestId('imported-runs-only').click();
    const list = page().getByTestId('imported-list');
    await expect(list.getByText(/^Review: /).first()).toBeVisible({ timeout: 30_000 });
    await expect(list.getByText('From Claude Code').first()).toHaveCount(0);
    await keepScreenshot(page(), '19-conversations-runs-only');
    const row = list.locator('[data-testid^="imported-conversation-"]', { hasText: /^Review: / }).first();
    await (await row.getByRole('button', { name: 'Open' }).count() ? row.getByRole('button', { name: 'Open' }) : row).click();
    const detail = page().getByTestId('imported-detail');
    await expect(detail).toBeVisible({ timeout: 30_000 });
    await expect(detail).toContainText('Review: ');
    await expect(detail.getByTestId('imported-detail-vendor')).toContainText('Unbiase Code');
    await expect(detail.getByTestId('imported-turn-1')).toContainText('You just finished a coding run');
    await keepScreenshot(page(), '20-review-run-detail');
  });
});
