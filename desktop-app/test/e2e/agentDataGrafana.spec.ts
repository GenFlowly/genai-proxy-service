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
/** The imported MCP server this check adopts: a stdio server with secrets, from this Mac's Claude Code. */
const SERVER_NAME = process.env.E2E_PROPOSAL ?? 'grafana';
/** A tool name the adopted server is known to offer. */
const TOOL_PATTERN = new RegExp(process.env.E2E_TOOL_PATTERN ?? 'search_dashboards|list_datasources|query_prometheus', 'i');

type Listed = { conversationId: string };
type LocalServer = { id: string; name: string; secretNames?: string[] };
type Proposal = { id: string; name: string; env?: Record<string, string>; adoptedAs?: string };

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

async function expectSignedIn(window: Page): Promise<void> {
  await expect(window.getByTestId('chat-sidebar').or(window.getByTestId('chat-sidebar-rail'))).toBeVisible({ timeout: 30_000 });
}

async function keepScreenshot(page: Page, name: string): Promise<void> {
  if (process.env.E2E_SHOT_DIR) await page.screenshot({ path: path.join(process.env.E2E_SHOT_DIR, `${name}.png`) });
}

function homeRepo(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), 'p24-e2e-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n\nA tiny project for testing.\n');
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

/** The proposals the Mac app keeps, from the agent data folder of the live profile. */
function proposalsOnDisk(): { file: string; list: Proposal[] }[] {
  const dir = path.join(LIVE_PROFILE_DIR, 'agent-data', 'global', 'mcp');
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => {
    const file = path.join(dir, f);
    return { file, list: JSON.parse(fs.readFileSync(file, 'utf8')) as Proposal[] };
  });
}

/**
 * UA-394 and UA-399: an imported MCP server with secrets is adopted from Settings › Mac app › Agent data into the
 * account as a local server, its env values go to the Keychain, and a Codex run on Build with that server ticked has
 * its tools. Against the dev API with the real Codex; the server runs on this Mac (Docker, for the Grafana one).
 * Everything the test makes it removes at the end: the server, its secrets, the adoption mark, the agent, the chat.
 */
test.describe('An imported MCP server, adopted and used by a Codex run, live mode', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(!LIVE, 'set E2E_TARGET=local');
  test.skip(LIVE && !fs.existsSync(LIVE_PROFILE_DIR), `sign in once with \`npm run e2e:profile\` (${LIVE_PROFILE_DIR})`);

  const AGENT_NAME = 'UA-399 e2e codex agent';
  const WORKSPACE = 'ua399-mcp-sandbox';
  const NANO = '{ vendor: OPENAI, model: gpt-5.4-nano }';
  const codeWord = `heron${Date.now().toString(36)}`;

  let launched: LaunchedApp | undefined;
  let api: Api;
  let folder = '';
  const made: { serverId?: string; proposalId?: string; agentId?: string; conversationId?: string } = {};
  let previousCodeAgentId: string | undefined;

  const app = (): ElectronApplication => launched!.app;
  const page = (): Page => launched!.window;

  test.beforeAll(async () => {
    test.setTimeout(120_000);
    folder = homeRepo();
    launched = await launchApp({ userDataDir: LIVE_PROFILE_DIR, env: { GENFLOWLY_API_ORIGIN: API, GENFLOWLY_TEST_FOLDER: folder } });
    await expectSignedIn(page());
    api = apiOf(page());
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
        const started = ((await api('GET', '/conversations?space=build&pageSize=50')).body?.conversations ?? []) as Listed[];
        const own = new Set(made.conversationId ? [made.conversationId] : []);
        for (const chat of started) {
          const first = (await api('GET', `/chat?conversationId=${encodeURIComponent(chat.conversationId)}`)).body?.promptAndResponseList?.[0];
          if (JSON.stringify(first?.prompt ?? '').includes(codeWord)) own.add(chat.conversationId);
        }
        for (const id of own) await remove('conversation', 'DELETE', `/conversation/${encodeURIComponent(id)}`);
        if (made.agentId) await remove('agent', 'DELETE', `/agents/${made.agentId}`);
        if (previousCodeAgentId !== undefined) {
          await remove('Build pick', 'POST', '/save-ai-config', { aiConfigPreferences: { preferredCodeAgentId: previousCodeAgentId } });
        }
        if (made.serverId) {
          // The secrets first, while the server is still known to the bridge; then the server itself. Each is
          // removed from Settings and confirmed in the Mac app's own window, as a person does (UA-719).
          await page().goto(new URL('/settings', page().url()).href);
          type Bridge = { unbiaseCode: { localSecrets(): Promise<Record<string, { name: string }[]>>; forgetLocalSecret(s: string, n: string): Promise<void> } };
          const names = (await page().evaluate(async (id) => ((await (window as unknown as Bridge).unbiaseCode.localSecrets())[id] ?? []).map((s) => s.name), made.serverId)) as string[];
          for (const name of names) {
            const forgetting = page().evaluate(([id, secret]) => (window as unknown as Bridge).unbiaseCode.forgetLocalSecret(id, secret), [made.serverId, name] as const);
            await (await windowTitled(app(), `Remove ${name} from this Mac?`)).getByRole('button', { name: 'Remove' }).click();
            await forgetting;
          }
          test.info().annotations.push({ type: 'secrets forgotten', description: names.join(', ') || 'none' });
          await remove('local server', 'DELETE', `/local-mcp-servers/${encodeURIComponent(made.serverId)}`);
        }
        if (made.proposalId) {
          for (const { file, list } of proposalsOnDisk()) {
            if (!list.some((p) => p.id === made.proposalId)) continue;
            fs.writeFileSync(file, JSON.stringify(list.map((p) => (p.id === made.proposalId ? { ...p, adoptedAs: undefined } : p)), null, 2));
          }
        }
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

  test('1. Add to Unbiase AI on the Agent data page makes the local server and keeps its secrets on this Mac', async () => {
    test.setTimeout(120_000);
    const proposal = proposalsOnDisk().flatMap((p) => p.list).find((p) => p.name === SERVER_NAME);
    test.skip(!proposal, `no imported proposal named ${SERVER_NAME}: import this Mac's coding tools first`);
    test.skip(Boolean(proposal!.adoptedAs), `${SERVER_NAME} is already adopted (${proposal!.adoptedAs}); nothing to add`);
    // Local servers are listed among the account's connectors, as kind "local".
    const servers = async (): Promise<LocalServer[]> => {
      const reply = await api('GET', '/connectors');
      const list = (reply.body?.connectors ?? reply.body ?? []) as { kind: string; local?: LocalServer | null }[];
      return list.filter((c) => c.kind === 'local' && c.local).map((c) => c.local!);
    };
    test.skip((await servers()).some((s) => s.name === SERVER_NAME), `the account already has a local server named ${SERVER_NAME}`);

    await page().goto(`${WEB}/settings/mac-app/agent-data`);
    const card = page().getByTestId('agent-data-mcp');
    await expect(card).toBeVisible({ timeout: 30_000 });
    const row = page().getByTestId(`agent-data-proposal-${proposal!.id}`);
    await expect(row).toBeVisible();
    await expect(row).toContainText(SERVER_NAME);
    await keepScreenshot(page(), '14-proposal-before');
    await page().getByTestId(`agent-data-add-${proposal!.id}`).click();
    made.proposalId = proposal!.id;
    const envKeys = Object.keys(proposal!.env ?? {});

    await expect.poll(async () => (await servers()).find((s) => s.name === SERVER_NAME)?.id, { timeout: 30_000 }).toBeTruthy();
    const server = (await servers()).find((s) => s.name === SERVER_NAME)!;
    made.serverId = server.id;
    expect(server.secretNames ?? []).toEqual(expect.arrayContaining(envKeys));

    // The secrets are on this Mac, with values, and the row says so.
    const secrets = (await page().evaluate(async (id) => {
      const bridge = (window as unknown as { unbiaseCode: { localSecrets(): Promise<Record<string, { name: string; set: boolean }[]>> } }).unbiaseCode;
      return (await bridge.localSecrets())[id] ?? [];
    }, server.id)) as { name: string; set: boolean }[];
    expect(secrets.map((s) => s.name).sort()).toEqual([...envKeys].sort());
    expect(secrets.every((s) => s.set), 'every env value went to the Keychain').toBe(true);
    await expect(page().getByTestId(`agent-data-adopted-${proposal!.id}`)).toBeVisible({ timeout: 30_000 });
    await keepScreenshot(page(), '15-proposal-adopted');
    console.log(`ADOPTED ${SERVER_NAME} as ${server.id} with secrets ${secrets.map((s) => s.name).join(', ')}`);
  });

  test('2. a Codex run on Build with the adopted server ticked lists its tools', async () => {
    test.setTimeout(420_000);
    test.skip(!made.serverId, 'needs the server of test 1');
    const spec = `specVersion: 1
name: "${AGENT_NAME}"
category: code
steps:
  - { id: code, type: CODING_AGENT, name: Look around, config: { agent: codex, workspace: ${WORKSPACE}, max_level: read, time_limit_minutes: 5, input_template: "{original_query}", output_key: code_report } }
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

    const prompt = `List the names of the MCP tools you have from the ${SERVER_NAME} server, one per line, and call none of them. Do not read or change any file. The code word is ${codeWord}.`;
    await page().getByRole('textbox').fill(prompt);
    await page().getByRole('button', { name: 'Generate' }).click();

    const dialog = await windowTitled(app(), 'Run Codex?', 120_000);
    await expect(dialog.getByText(AGENT_NAME)).toBeVisible();
    await dialog.locator('input[name=level][value=read]').check();
    const tick = dialog.locator(`input[name=server][value="local:${made.serverId}"]`);
    await expect(tick, 'the adopted server is offered').toHaveCount(1);
    await tick.check();
    await dialog.locator('input[name=remember][value=run]').check();
    await keepScreenshot(dialog, '16-run-dialog-with-server');
    await dialog.getByRole('button', { name: 'Run' }).click();

    await expect(page()).toHaveURL(new RegExp(`^${WEB}/build/[^/?#]+$`), { timeout: 300_000 });
    const id = decodeURIComponent(new URL(page().url()).pathname.split('/')[2]);
    made.conversationId = id;
    const reply = async () => {
      const chat = (await api('GET', `/chat?conversationId=${encodeURIComponent(id)}`)).body;
      const responses = (chat?.promptAndResponseList?.[0]?.responses ?? []) as { text?: string | null; inFlight?: boolean }[];
      return { text: responses.map((r) => r.text ?? '').join('\n'), done: !chat?.pendingRunId && responses.length > 0 && responses.every((r) => !r.inFlight && !!r.text?.trim()) };
    };
    await expect.poll(async () => (await reply()).done, { timeout: 300_000, intervals: [2_000] }).toBe(true);
    const text = (await reply()).text;
    console.log(`REPLY (${text.length} chars):\n${text.slice(0, 1500)}`);
    await keepScreenshot(page(), '17-build-reply-with-tools');
    expect(text, 'the run named the server\'s tools').toMatch(TOOL_PATTERN);
    expect(fs.readFileSync(path.join(folder, 'README.md'), 'utf8')).toBe('# Demo\n\nA tiny project for testing.\n');
  });
});
