import type { ElectronApplication, Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { APP_ORIGINS } from '../../src/main/config';
import { CLEAN_SHELL_ENV } from '../cleanShell';
import { fixturePath } from '../fake-cli/fakeCli';
import { clickMenuItem, FAKE_CLAUDE_CODE_ENV, launchApp, LaunchedApp, LIVE, LIVE_PROFILE_DIR, menuLabels, runnerState, screenshotOnFailure, tickedMenuItems, windowTitled } from './app';

const WEB = APP_ORIGINS.local[0];
/** The Open items of the page menus, in their order (UA-562). */
const OPEN_IDS = ['open-chat', 'open-build', 'open-memory', 'open-agents', 'open-instructions'];
/**
 * Where the local web app calls our API (its REACT_APP_BACKEND_URL). The app is launched with the same origin, as the
 * runner signs in from the window's calls there.
 */
const API = new URL(process.env.E2E_API_ORIGIN ?? 'http://localhost:8083').origin;

/** Calls our API from the page, with its own sign-in; the token stays in the page. */
function apiOf(window: Page) {
  return (method: string, path: string, body?: object) =>
    window.evaluate(async ({ api, method, path, body }) => {
      let token = '';
      for (const [key, value] of Object.entries(localStorage)) {
        if (key.includes('auth0spajs') && !key.includes('@@user@@')) token = JSON.parse(value).body?.access_token ?? token;
      }
      const reply = await fetch(`${api}/api/v1${path}`, {
        method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body && JSON.stringify(body),
      });
      const text = await reply.text();
      return { status: reply.status, body: text ? JSON.parse(text) : null };
    }, { api: API, method, path, body });
}
type Api = ReturnType<typeof apiOf>;

/** Signed in: the Chat page with its sidebar, and no way to log in. The Mac app has no navbar strip (UA-521). */
async function expectSignedIn(window: Page): Promise<void> {
  await expect(window.getByTestId('chat-sidebar').or(window.getByTestId('chat-sidebar-rail'))).toBeVisible({ timeout: 30_000 });
  await expect(window.getByTestId('navbar-menu')).toHaveCount(0);
  await expect(window.getByRole('button', { name: /log ?in|sign ?in/i })).toHaveCount(0);
}

/** Screenshots for the issues, when E2E_SHOT_DIR names a folder. */
async function keepScreenshot(page: Page, name: string): Promise<void> {
  if (process.env.E2E_SHOT_DIR) await page.screenshot({ path: path.join(process.env.E2E_SHOT_DIR, `${name}.png`) });
}

/**
 * Live mode: the app shows the local web app (APP_ORIGINS.local) against the local stack, with the profile signed in
 * once by hand (`npm run e2e:profile`). Run before merging; not in CI.
 */
test.describe('Mac app shell, live mode', () => {
  test.skip(!LIVE, 'set E2E_TARGET=local');
  test.skip(LIVE && !fs.existsSync(LIVE_PROFILE_DIR), `sign in once with \`npm run e2e:profile\` (${LIVE_PROFILE_DIR})`);

  let launched: LaunchedApp | undefined;

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await launched?.app.close();
    launched = undefined;
  });

  const launch = () => launchApp({ userDataDir: LIVE_PROFILE_DIR, env: { GENFLOWLY_API_ORIGIN: API } });

  test('shows the signed-in web app: the chat page and the agents list', async () => {
    launched = await launch();
    const { window } = launched;
    await expectSignedIn(window);
    await window.goto(`${WEB}/chat`);
    await expect(window.getByRole('button', { name: 'Generate' })).toBeVisible({ timeout: 30_000 });
    await expect(window.getByRole('textbox')).toBeVisible();
    await window.goto(`${WEB}/agents`);
    await expect(window.getByTestId('agents-grid')).toBeVisible({ timeout: 30_000 });
    await expect(window.getByTestId('agent-tile-step').first()).toBeVisible();
  });

  test('the Coding agent step: add it, set it up and save; it reloads with the same settings', async () => {
    test.setTimeout(120_000);
    launched = await launch();
    const { window } = launched;
    await expectSignedIn(window);
    const api = apiOf(window);
    const spec = `specVersion: 1
name: "Coding agent step (e2e)"
category: conversation
steps:
  - { id: plan, type: QUERY_ANALYZER, name: Plan the fix, config: { output_key: plan, input_template: "{original_query}" } }
  - { id: answer, type: RESPONSE_GENERATOR, name: Answer, config: { output_key: generated_response, input_template: "{plan}" } }
routes:
  - { from: START, to: plan }
  - { from: plan, to: answer }
  - { from: answer, to: END }
`;
    // The page keeps its token a moment after it shows signed in.
    await expect.poll(async () => (await api('GET', '/agents')).status, { timeout: 15_000 }).toBe(200);
    const imported = await api('POST', '/agents/import', { spec });
    expect(imported, JSON.stringify(imported)).toMatchObject({ status: 200 });
    const agentId: string = imported.body.agent.graphId;
    try {
      const nodes = async () => (await api('GET', `/agents/${agentId}`)).body.nodes as { nodeId: string; nodeType: string; name: string; config: string }[];
      const planId = (await nodes()).find((n) => n.name === 'Plan the fix')!.nodeId;
      const steps = 'agent-editor-steps';
      await window.goto(`${WEB}/agents/${agentId}`);
      await window.getByTestId(`${steps}-add-${planId}`).click();
      await window.getByTestId(`${steps}-add-${planId}-CODING_AGENT`).click();
      const field = (key: string) => window.getByTestId(`${steps}-settings-field-${key}`);
      await field('agent').selectOption('codex');
      await field('model').fill('gpt-5.4-codex');
      await field('workspace').fill('e2e-demo');
      await field('max_level').selectOption('read');
      await field('time_limit_minutes').fill('15');
      const added = window.locator(`[data-testid^="${steps}-reply-name-"]`).first();
      await added.fill('Code report');
      await added.press('Enter');
      await expect(window.locator(`[data-testid^="${steps}-summary-"]`).filter({ hasText: 'Codex (gpt-5.4-codex) in e2e-demo' })).toBeVisible();
      // A draft saves itself; Save shows only for an agent without drafts.
      const save = window.getByTestId('agent-editor-save');
      if ((await save.isVisible()) && (await save.isEnabled())) await save.click();
      const version = async () => (await api('GET', `/agents/${agentId}`)).body.version as number;
      const before = await version();
      await window.getByTestId('agent-editor-commit').click();
      await window.getByTestId('agent-editor-commit-confirm').click();
      await expect.poll(version, { timeout: 20_000 }).toBeGreaterThan(before);
      await expect(window.getByTestId('agent-editor-commit-panel')).toHaveCount(0);
      const coding = (await nodes()).find((n) => n.nodeType === 'CODING_AGENT')!;
      expect(JSON.parse(coding.config)).toMatchObject({
        agent: 'codex', model: 'gpt-5.4-codex', workspace: 'e2e-demo', max_level: 'read', time_limit_minutes: 15, output_key: 'code_report',
      });
      // The editor drops its "Leave site?" guard a moment after a commit returns.
      await window.waitForTimeout(5000);
      await window.reload();
      await window.getByTestId(`${steps}-toggle-${coding.nodeId}`).click();
      await expect(field('agent')).toHaveValue('codex');
      await expect(field('model')).toHaveValue('gpt-5.4-codex');
      await expect(field('workspace')).toHaveValue('e2e-demo');
      await expect(field('max_level')).toHaveValue('read');
      await expect(field('time_limit_minutes')).toHaveValue('15');
      await expect(window.getByTestId(`${steps}-reply-name-${coding.nodeId}`)).toHaveValue('Code report');
    } finally {
      await api('DELETE', `/agents/${agentId}`);
    }
  });

  test('a server added in Settings → Connectors shows its secret on this Mac, not set yet', async () => {
    test.setTimeout(90_000);
    // The runner signs in from the window's calls to our API, which this web app makes to API directly.
    launched = await launch();
    const { app, window } = launched;
    await expectSignedIn(window);
    await expect.poll(async () => (await runnerState(app)).kind, { timeout: 30_000 }).toBe('connected');
    const name = `E2E local ${Date.now()}`;
    await window.goto(`${WEB}/settings/connectors/connectors`);
    await window.getByTestId('add-connector').click();
    await window.getByTestId('choose-local-server').click();
    const form = window.getByTestId('local-connector-form');
    await expect(form.locator('input[type="password"]')).toHaveCount(0);
    // The web's text fields are named by their placeholders.
    await form.getByPlaceholder('e.g. Playwright').fill(name);
    await form.getByPlaceholder('npx').fill('node');
    await form.getByTestId('local-args').fill('server.js');
    await form.getByTestId('local-secret-names').fill('E2E_TOKEN');
    await form.getByTestId('save-local-server').click();
    const row = window.locator('[data-testid^="connector-row-"]', { hasText: name });
    await expect(row).toContainText('Not started on a Mac yet', { timeout: 15_000 });
    const serverId = (await row.getAttribute('data-testid'))!.replace('connector-row-', '');
    window.on('dialog', (dialog) => void dialog.accept());
    try {
      await expect(row.getByTestId(`local-secret-${serverId}-E2E_TOKEN`)).toContainText('Not set', { timeout: 15_000 });
      await expect(row.getByTestId(`set-secret-${serverId}-E2E_TOKEN`)).toBeVisible();
      await expect(row.getByTestId(`test-local-${serverId}`)).toBeVisible();
    } finally {
      await window.getByTestId(`disconnect-connector-${serverId}`).click();
      await expect(row).toHaveCount(0, { timeout: 15_000 });
    }
  });

  test('sends the user-agent marker with its API calls', async () => {
    launched = await launch();
    const { window } = launched;
    const apiCall = window.waitForRequest((request) => new URL(request.url()).pathname.startsWith('/api/'));
    await expectSignedIn(window);
    const userAgent = (await apiCall).headers()['user-agent'];
    expect(userAgent).toMatch(/GenflowlyDesktop\/0\.1\.0 runner\/[0-9a-f-]{36}$/);
  });
});

/** A git repository under $HOME for the coding step's workspace, as a person's project folder would be. */
function homeRepo(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), 'p24-e2e-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n\nA tiny project for testing.\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

/** The Chat page's sidebar (Build's too) open, as it may have been left folded to its rail. */
async function openChatSidebar(window: Page): Promise<void> {
  const open = window.getByTestId('chat-sidebar');
  const rail = window.getByTestId('chat-sidebar-rail');
  await expect(open.or(rail)).toBeVisible({ timeout: 30_000 });
  if (await rail.isVisible()) await window.getByTestId('chat-sidebar-expand').click();
  await expect(open).toBeVisible();
}

/** The AI settings dock open, where the agent picker is. */
async function openAiDock(window: Page): Promise<void> {
  const open = window.getByTestId('ai-dock');
  const strip = window.getByTestId('ai-dock-strip');
  await expect(open.or(strip)).toBeVisible({ timeout: 30_000 });
  if (await strip.isVisible()) await window.getByTestId('ai-dock-expand').click();
  await expect(open).toBeVisible();
}

/** Opens a page of the web app by loading it, as pasting its address would. */
async function openPage(window: Page, pagePath: string): Promise<void> {
  await window.goto(`${WEB}${pagePath}`);
  await openChatSidebar(window);
}

/** The sidebar's chats, once its list has loaded: the account has chats in Chat, so the list isn't empty there. */
async function chatsListed(window: Page): Promise<void> {
  await expect(window.getByTestId('chats-widget').locator('[data-testid^="conv-history-item-"]').first()).toBeVisible({ timeout: 30_000 });
}

/** Opens a chat row's More actions menu in the sidebar. */
async function rowMenu(window: Page, conversationId: string): Promise<void> {
  await window.getByTestId(`conv-history-item-${conversationId}`).first().hover();
  await window.getByTestId(`conv-history-item-${conversationId}-more`).first().click();
}

/** The search field at the top of the sidebar: its results replace the cards. */
async function searchSidebar(window: Page, query: string): Promise<void> {
  const field = window.getByTestId('chat-sidebar-search');
  const input = (await field.evaluate((element) => element.tagName)) === 'INPUT' ? field : field.locator('input');
  await input.fill(query);
  await expect(window.getByTestId('menu-search-results')).toBeVisible({ timeout: 15_000 });
}

interface Listed {
  conversationId: string;
  title?: string | null;
}

/** UA-326 and UA-328 in the Mac app: Build among the pages, and the page menus changing the web app's page in place (UA-562). */
test.describe('Build among the pages and the page menus, live mode', () => {
  test.skip(!LIVE, 'set E2E_TARGET=local');
  test.skip(LIVE && !fs.existsSync(LIVE_PROFILE_DIR), `sign in once with \`npm run e2e:profile\` (${LIVE_PROFILE_DIR})`);

  let launched: LaunchedApp | undefined;

  test.beforeEach(async () => {
    launched = await launchApp({ userDataDir: LIVE_PROFILE_DIR, env: { GENFLOWLY_API_ORIGIN: API } });
    await expectSignedIn(launched.window);
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await launched?.app.close();
    launched = undefined;
  });

  const app = (): ElectronApplication => launched!.app;
  const page = (): Page => launched!.window;

  /** Gone when the page reloads. */
  const markPage = () => page().evaluate(() => Object.assign(globalThis, { __p24SamePage: true }));
  const samePage = () => page().evaluate(() => (globalThis as { __p24SamePage?: boolean }).__p24SamePage === true);

  test("1. the page has no navbar strip; Build's menu comes right after Chat's and ticks Open Build on /build, which shows the sidebar with Projects and Chats", async () => {
    await page().goto(`${WEB}/chat`);
    await expectSignedIn(page());
    expect(await app().evaluate(({ Menu }) => Menu.getApplicationMenu()!.items.slice(3, 8).map((item) => item.label))).toEqual(['Chat', 'Build', 'Memory', 'Agents', 'Instructions']);
    expect(await menuLabels(app(), 'Build')).toEqual(['Open Build', 'New Chat']);
    await expect.poll(() => tickedMenuItems(app(), OPEN_IDS)).toEqual(['open-chat']);
    await clickMenuItem(app(), 'open-build');
    await expect(page()).toHaveURL(`${WEB}/build`);
    await openChatSidebar(page());
    await expect(page().getByTestId('projects-widget')).toBeVisible({ timeout: 30_000 });
    await expect(page().getByTestId('chats-widget')).toBeVisible();
    await expect.poll(() => tickedMenuItems(app(), OPEN_IDS)).toEqual(['open-build']);
    await keepScreenshot(page(), 'build-page-open-tick-and-sidebar');
  });

  test('2. Open Build changes the page in place, and Open Chat comes back', async () => {
    await openPage(page(), '/chat');
    await markPage();
    await clickMenuItem(app(), 'open-build');
    await expect(page()).toHaveURL(`${WEB}/build`);
    await openChatSidebar(page());
    await expect(page().getByTestId('projects-widget')).toBeVisible({ timeout: 30_000 });
    expect(await samePage(), 'Open Build changes the page without a reload').toBe(true);
    await clickMenuItem(app(), 'open-chat');
    await expect(page()).toHaveURL(`${WEB}/chat`);
    expect(await samePage(), 'Open Chat changes the page without a reload').toBe(true);
  });

  test('2. the chat open on Chat is open again after Open Build and Open Chat', async () => {
    const chats = (await apiOf(page())('GET', '/conversations?space=chat&pageSize=5')).body.conversations as Listed[];
    const open = chats.find((chat) => chat.title?.trim());
    test.skip(!open, 'the account has no titled chat to keep open');
    await openPage(page(), `/chat/${open!.conversationId}`);
    await expect.poll(() => page().title(), { timeout: 30_000 }).toContain(open!.title!.trim());
    await markPage();
    await clickMenuItem(app(), 'open-build');
    await expect(page()).toHaveURL(`${WEB}/build`);
    await clickMenuItem(app(), 'open-chat');
    await expect(page()).toHaveURL(new RegExp(`^${WEB}/chat`));
    expect(await samePage(), 'the round trip changes the page without a reload').toBe(true);
    await expect(page(), 'the chat open on Chat is open again').toHaveURL(`${WEB}/chat/${open!.conversationId}`);
    await expect.poll(() => page().title()).toContain(open!.title!.trim());
  });
});

/**
 * UA-332: the Build page in the Mac app, from a Code agent to a finished coding run, against the local stack. The run's
 * coding step is the fake Claude Code, editing a repository made for the test under $HOME; the run dialog is answered
 * for this run only, so no preference is saved. Everything the test makes it deletes at the end.
 */
test.describe('The Build page and the Code category, live mode', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(!LIVE, 'set E2E_TARGET=local');
  test.skip(LIVE && !fs.existsSync(LIVE_PROFILE_DIR), `sign in once with \`npm run e2e:profile\` (${LIVE_PROFILE_DIR})`);

  const AGENT_NAME = 'P24 e2e code agent';
  const PROJECT_NAME = 'P24 e2e build project';
  const WORKSPACE = 'p24-sandbox';
  const NANO = '{ vendor: OPENAI, model: gpt-5.4-nano }';
  /** A word only this run's chat has, for search. */
  const codeWord = `zebra${Date.now().toString(36)}`;

  let launched: LaunchedApp | undefined;
  let api: Api;
  let folder = '';
  const made: { agentId?: string; conversationId?: string; projectId?: string } = {};
  /** The account's Build pick before the test; picking on Build saves it to the account. */
  let previousCodeAgentId: string | undefined;

  const app = (): ElectronApplication => launched!.app;
  const page = (): Page => launched!.window;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    folder = homeRepo();
    launched = await launchApp({
      userDataDir: LIVE_PROFILE_DIR,
      env: {
        GENFLOWLY_API_ORIGIN: API,
        ...FAKE_CLAUDE_CODE_ENV,
        ...CLEAN_SHELL_ENV,
        FAKE_CLI_FIXTURE: fixturePath('claude-code', 'edit-files'),
        GENFLOWLY_TEST_FOLDER: folder,
      },
    });
    await expectSignedIn(page());
    api = apiOf(page());
    // The page keeps its token a moment after it shows signed in.
    await expect.poll(async () => (await api('GET', '/agents')).status, { timeout: 15_000 }).toBe(200);
    const onboard = page().waitForResponse((reply) => reply.url() === `${API}/api/v1/onboard` && reply.request().method() === 'POST', { timeout: 30_000 });
    await page().reload();
    previousCodeAgentId = ((await (await onboard).json()).aiConfigPreferences?.preferredCodeAgentId as string | undefined) ?? '';
    await expectSignedIn(page());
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
        const remove = async (what: string, method: string, apiPath: string, body?: object) => {
          const reply = await api(method, apiPath, body).catch((error: Error) => ({ status: 0, body: error.message }));
          if (reply.status >= 300) left.push(`${what}: ${reply.status}`);
        };
        // The chat, and any the test started but didn't get to see the address of: their first prompt has the code word.
        const started = ((await api('GET', '/conversations?space=build&pageSize=50')).body?.conversations ?? []) as Listed[];
        const own = new Set(made.conversationId ? [made.conversationId] : []);
        for (const chat of started) {
          const first = (await api('GET', `/chat?conversationId=${encodeURIComponent(chat.conversationId)}`)).body?.promptAndResponseList?.[0];
          if (JSON.stringify(first?.prompt ?? '').includes(codeWord)) own.add(chat.conversationId);
        }
        for (const id of own) await remove('conversation', 'DELETE', `/conversation/${encodeURIComponent(id)}`);
        if (made.projectId) await remove('project', 'DELETE', `/project?projectId=${encodeURIComponent(made.projectId)}`);
        if (made.agentId) await remove('agent', 'DELETE', `/agents/${made.agentId}`);
        if (previousCodeAgentId !== undefined) {
          await remove('Build pick', 'POST', '/save-ai-config', { aiConfigPreferences: { preferredCodeAgentId: previousCodeAgentId } });
        }
        // The app's note of the workspace's folder goes with the folder.
        const workspaces = () => app().evaluate(() => (globalThis as unknown as { __unbiaseRunner: { workspaces(): { name: string }[] } })
          .__unbiaseRunner.workspaces().map((w) => w.name));
        if ((await workspaces()).includes(WORKSPACE)) {
          await page().goto(`${WEB}/settings/mac-app/folders`);
          await page().getByTestId(`mac-folder-forget-${WORKSPACE}`).click();
          await expect.poll(workspaces).not.toContain(WORKSPACE);
        }
      }
    } finally {
      await launched?.app.close();
      launched = undefined;
      if (folder) fs.rmSync(folder, { recursive: true, force: true });
    }
    expect(left, 'everything the test made is deleted').toEqual([]);
  });

  test('3. a Code agent made through the API, LLM Loop → Coding agent → LLM Loop, comes back in the Code category', async () => {
    const spec = `specVersion: 1
name: "${AGENT_NAME}"
category: code
steps:
  - { id: plan, type: QUERY_ANALYZER, name: Plan the change, config: { output_key: plan, input_template: "{original_query}", model_preference: ${NANO} } }
  - { id: code, type: CODING_AGENT, name: Make the change, config: { agent: claude-code, model: haiku, workspace: ${WORKSPACE}, max_level: edit, time_limit_minutes: 5, input_template: "{original_query}", output_key: code_report } }
  - { id: answer, type: RESPONSE_GENERATOR, name: Answer, config: { output_key: generated_response, input_template: "{code_report}", model_preference: ${NANO} } }
routes:
  - { from: START, to: plan }
  - { from: plan, to: code }
  - { from: code, to: answer }
  - { from: answer, to: END }
`;
    const imported = await api('POST', '/agents/import', { spec });
    expect(imported, JSON.stringify(imported)).toMatchObject({ status: 200 });
    made.agentId = imported.body.agent.graphId as string;
    expect(imported.body.agent.category).toBe('CODE');
    const agent = await api('GET', `/agents/${made.agentId}`);
    expect(agent.body).toMatchObject({ name: AGENT_NAME, category: 'CODE' });
    expect((agent.body.nodes as { nodeType: string }[]).map((n) => n.nodeType)).toContain('CODING_AGENT');
    const listed = (await api('GET', '/agents')).body.agents as { graphId: string; category: string }[];
    expect(listed.find((a) => a.graphId === made.agentId)?.category).toBe('CODE');
  });

  test('4. on Build the Code agent runs its coding step; the chat is listed, pinned and found on Build only', async () => {
    test.setTimeout(360_000);
    test.skip(!made.agentId, 'needs the Code agent of test 3');
    await openPage(page(), '/build');
    await openAiDock(page());
    const picker = page().getByTestId('agent-picker-select');
    await expect(picker.locator(`option[value="${made.agentId}"]`)).toHaveCount(1, { timeout: 30_000 });
    const agents = (await api('GET', '/agents')).body.agents as { graphId: string; category: string }[];
    const offered = await picker.locator('option').evaluateAll((options) => options.map((o) => (o as HTMLOptionElement).value));
    expect(offered.filter((id) => agents.find((a) => a.graphId === id)?.category !== 'CODE'), 'Build offers Code agents only').toEqual([]);
    await picker.selectOption(made.agentId!);
    await expect(picker).toHaveValue(made.agentId!);
    await expect.poll(async () => (await runnerState(app())).kind, { timeout: 30_000 }).toBe('connected');

    const prompt = `Add the line 'Hello from the spike.' at the end of README.md. The code word is ${codeWord} for search.`;
    await page().getByRole('textbox').fill(prompt);
    await page().getByRole('button', { name: 'Generate' }).click();

    const dialog = await windowTitled(app(), 'Run Claude Code?', 120_000);
    await expect(dialog.getByText(AGENT_NAME)).toBeVisible();
    await expect(dialog.getByText(folder)).toBeVisible();
    await dialog.locator('input[name=level][value=edit]').check();
    await dialog.locator('input[name=remember][value=run]').check();
    await keepScreenshot(dialog, 'build-run-dialog');
    await dialog.getByRole('button', { name: 'Run' }).click();
    await keepScreenshot(page(), 'build-chat-coding-step-running');

    // The new chat's address comes with the end of its first reply.
    await expect(page()).toHaveURL(new RegExp(`^${WEB}/build/[^/?#]+$`), { timeout: 240_000 });
    const id = decodeURIComponent(new URL(page().url()).pathname.split('/')[2]);
    made.conversationId = id;

    // The reply is done: no run in flight, and an answer after the coding step.
    const reply = async () => {
      const chat = (await api('GET', `/chat?conversationId=${encodeURIComponent(id)}`)).body;
      const responses = (chat?.promptAndResponseList?.[0]?.responses ?? []) as { text?: string | null; inFlight?: boolean }[];
      return { space: chat?.space, done: !chat?.pendingRunId && responses.length > 0 && responses.every((r) => !r.inFlight && !!r.text?.trim()) };
    };
    await expect.poll(async () => (await reply()).done, { timeout: 240_000, intervals: [2_000] }).toBe(true);
    expect((await reply()).space).toBe('build');
    expect(fs.readFileSync(path.join(folder, 'README.md'), 'utf8'), 'the coding step edited the workspace').toContain('Hello from the spike.');
    await keepScreenshot(page(), 'build-chat-after-run');

    // Listed on Build, not on Chat.
    const listed = async (space: string) => ((await api('GET', `/conversations?space=${space}&pageSize=50`)).body.conversations as Listed[])
      .map((c) => c.conversationId);
    expect(await listed('build')).toContain(id);
    expect(await listed('chat')).not.toContain(id);
    await openPage(page(), '/build');
    await expect(page().getByTestId(`conv-history-item-${id}`)).toBeVisible({ timeout: 30_000 });
    await openPage(page(), '/chat');
    await chatsListed(page());
    await expect(page().getByTestId(`conv-history-item-${id}`)).toHaveCount(0);

    // Pinned on Build, from its row; not pinned on Chat. The sidebar's first pinned list is in before the click: one
    // arriving after it would replace the pin shown at once.
    const pinnedLoaded = page().waitForResponse((reply) => reply.url().startsWith(`${API}/api/v1/conversations/pinned?space=build`));
    await openPage(page(), '/build');
    await pinnedLoaded;
    await rowMenu(page(), id);
    await page().getByTestId(`conv-pin-btn-${id}`).click();
    const pinned = async (space: string) => ((await api('GET', `/conversations/pinned?space=${space}`)).body.conversations as Listed[])
      .map((c) => c.conversationId);
    await expect.poll(() => pinned('build')).toContain(id);
    expect(await pinned('chat')).not.toContain(id);
    await expect(page().getByTestId('chats-widget').getByText('Pinned', { exact: true })).toBeVisible();
    await keepScreenshot(page(), 'build-sidebar-pinned');
    await openPage(page(), '/chat');
    await chatsListed(page());
    await expect(page().getByTestId(`conv-history-item-${id}`)).toHaveCount(0);

    // Found by search on Build, not on Chat. An account without a vector database can't search: then only the space
    // each page's search asks for is checked.
    const search = (space: string) => api('GET', `/search?q=${codeWord}&types=conversation&space=${space}`);
    const searchable = (await search('build')).status !== 409;
    test.info().annotations.push({ type: 'search', description: searchable ? 'searched' : 'the account has no vector database: search not run' });
    if (searchable) {
      const found = async (space: string) => ((await search(space)).body.results as { key: string }[]).map((r) => r.key);
      await expect.poll(() => found('build'), { timeout: 60_000 }).toContain(id);
      expect(await found('chat')).not.toContain(id);
    }
    for (const space of ['build', 'chat']) {
      await openPage(page(), `/${space}`);
      const asked = page().waitForRequest((request) => request.url().startsWith(`${API}/api/v1/search?`));
      await searchSidebar(page(), codeWord);
      expect(new URL((await asked).url()).searchParams.get('space'), `${space}'s search asks for its own space`).toBe(space);
      if (!searchable) continue;
      if (space === 'build') {
        await expect(page().getByTestId(`menu-search-result-${id}`)).toBeVisible({ timeout: 30_000 });
        await keepScreenshot(page(), 'build-search-finds-it');
      } else {
        await expect(page().getByTestId('menu-search-results')).toContainText('No results', { timeout: 30_000 });
        await expect(page().getByTestId(`menu-search-result-${id}`)).toHaveCount(0);
      }
    }
  });

  test('5. a project made on Build holds the Build chat and is on Build only', async () => {
    test.setTimeout(120_000);
    test.skip(!made.conversationId, 'needs the Build chat of test 4');
    const id = made.conversationId!;
    await openPage(page(), '/build');
    await page().getByTestId('conv-history-new-project').click();
    await page().getByTestId('new-project-name-input').fill(PROJECT_NAME);
    await page().getByTestId('new-project-create-btn').click();
    const projects = async (space: string) => (await api('GET', `/projects?space=${space}`)).body.projects as { projectId: string; name: string; space?: string }[];
    await expect.poll(async () => (await projects('build')).find((p) => p.name === PROJECT_NAME)?.projectId, { timeout: 15_000 }).toBeTruthy();
    const project = (await projects('build')).find((p) => p.name === PROJECT_NAME)!;
    made.projectId = project.projectId;
    expect(project.space).toBe('build');

    await rowMenu(page(), id);
    await page().getByTestId(`conv-move-btn-${id}`).click();
    await page().getByTestId(`move-to-project-${project.projectId}`).click();
    const inProject = async () => ((await api('GET', `/projects/conversations?projectId=${encodeURIComponent(project.projectId)}&space=build`))
      .body.conversations as Listed[]).map((c) => c.conversationId);
    await expect.poll(inProject, { timeout: 15_000 }).toContain(id);
    await expect(page().getByTestId(`conv-history-project-${project.projectId}`)).toBeVisible({ timeout: 15_000 });
    await keepScreenshot(page(), 'build-project-with-chat');

    expect((await projects('chat')).map((p) => p.projectId)).not.toContain(project.projectId);
    const fromChat = await api('GET', `/projects/conversations?projectId=${encodeURIComponent(project.projectId)}&space=chat`);
    expect(fromChat.status).toBe(400);
    await openPage(page(), '/chat');
    await chatsListed(page());
    await expect(page().getByTestId(`conv-history-project-${project.projectId}`)).toHaveCount(0);
    await expect(page().getByTestId('projects-widget')).not.toContainText(PROJECT_NAME);
  });

  test("6. the Build chat's /chat/:id lands on /build/:id", async () => {
    test.skip(!made.conversationId, 'needs the Build chat of test 4');
    const id = made.conversationId!;
    await page().goto(`${WEB}/chat/${encodeURIComponent(id)}`);
    await expect(page()).toHaveURL(`${WEB}/build/${encodeURIComponent(id)}`, { timeout: 30_000 });
    await openChatSidebar(page());
    await expect.poll(() => tickedMenuItems(app(), OPEN_IDS)).toEqual(['open-build']);
    await keepScreenshot(page(), 'chat-url-lands-on-build');
  });
});
