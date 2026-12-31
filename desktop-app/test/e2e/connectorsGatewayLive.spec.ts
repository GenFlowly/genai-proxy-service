import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { hostToken } from '../../src/facade/types';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { connectorAddressTitle } from '../../src/main/jobDialogs';
import { FakeOpenAi, toolResultIn } from '../fake-vendor/openai';
import { closeApp, launchApp, LaunchedApp, realEngineEnv, refuse, screenshot, screenshotOnFailure, windowTitled } from './app';
import { hasWebBuild, logLines, pageReady, pastFirstRun, splashGone, UNREACHABLE_API, WEB_BUILD, WEB_BUILD_HELP } from './webBuild';

/*
 * Connector calls through the key gateway, live as This Mac (UA-962..965), run by hand with
 * E2E_CONNECTORS_LIVE=1: the real Mac web build and the real engine in its sandbox, real public
 * servers (DeepWiki over MCP, which takes no key; the Swagger petstore over its OpenAPI description),
 * and a fake model that calls the agent's tool, so a Chat turn spends nothing. A private address is
 * put to the person before anything is sent. E2E_CONNECTORS_PROFILE keeps the profile, for a
 * connector saved by an earlier build. Hidden throughout.
 */

const DEEPWIKI = 'https://mcp.deepwiki.com/mcp';
const PETSTORE_SPEC = 'https://petstore.swagger.io/v2/swagger.json';
const KEY = `sk-e2e-${'g'.repeat(24)}`;
const HEADERS = { Authorization: `Bearer ${hostToken('local')}`, 'Content-Type': 'application/json' };

async function api<T = Record<string, unknown>>(page: Page, method: string, apiPath: string, body?: unknown): Promise<{ status: number; body: T }> {
  return page.evaluate(async ([m, p, b, headers]) => {
    const response = await fetch(`/api/v1${p}`, { method: m as string, headers: headers as Record<string, string>, ...(b !== undefined && { body: JSON.stringify(b) }) });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }, [method, apiPath, body, HEADERS] as const);
}

/** An agent with one step that answers, and the one tool it may call. */
function agentWith(graphId: string, tool: string) {
  const at = new Date().toISOString();
  const node = (nodeId: string, nodeType: string, name: string, config: unknown) => ({ nodeId, nodeType, name, config: JSON.stringify(config) });
  return {
    graphId, customerId: 'local', name: graphId, isDefault: false, entryPoint: 'agent', maxIterations: 10, createdAt: at, updatedAt: at,
    nodes: [
      node('agent', 'RESPONSE_GENERATOR', 'Answer', { input_template: '{original_query}', output_key: 'generated_response', is_streaming: true, include_conversation_history: false, tools: [tool] }),
      node('tools', 'TOOL_EXECUTOR', 'Tools', { tools: [tool] }),
    ],
    edges: JSON.stringify({ edges: [{ from: 'tools', to: 'agent' }], conditional_edges: [{ from: 'agent', condition_type: 'tool_route', routes: { builtin: 'tools', caller: '__end__', none: '__end__' } }] }),
  };
}

test.describe('Connector calls through the key gateway, live as This Mac (UA-962..965)', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(process.env.E2E_CONNECTORS_LIVE !== '1', 'set E2E_CONNECTORS_LIVE=1');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);
  const engine = realEngineEnv();
  test.skip(!engine, 'needs the Mac venv');
  const shots = () => process.env.GENFLOWLY_SCREENSHOTS_DIR ?? test.info().outputDir;

  let vendor: FakeOpenAi;
  let launched: LaunchedApp | undefined;
  /** The tool the fake model calls, and with what. */
  let calls: { name: string; arguments: Record<string, unknown> } | null = null;

  test.beforeEach(async () => {
    vendor = await new FakeOpenAi({
      words: () => ['Done.'],
      tool: ({ body }) => (calls && body.includes(`"${calls.name}"`) && body.includes('USE') ? calls : null),
    }).start();
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
    await vendor.stop();
  });

  async function launch(): Promise<LaunchedApp> {
    const profile = process.env.E2E_CONNECTORS_PROFILE;
    launched = await launchApp({ ...(profile && { userDataDir: profile }), env: {
      ...engine!, GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: UNREACHABLE_API,
      GENFLOWLY_GATEWAY_OPENAI_URL: vendor.url, GENFLOWLY_TEST_GATEWAY_HTTP: '1', GENFLOWLY_TEST_VENDOR_KEYS: JSON.stringify({ 'llm:local/openai': KEY }),
    } });
    const { app, window } = launched;
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __unbiaseRunner?: { engine(): { state: { kind: string } } | null } }).__unbiaseRunner!.engine()?.state.kind), { timeout: 120_000 }).toBe('ready');
    await pastFirstRun(app, window, true);
    await window.goto(`${APP_SCHEME_ORIGIN}/settings/connectors/connectors`);
    await pageReady(window);
    return launched;
  }

  const keep = (profile: string, agent: ReturnType<typeof agentWith>) => {
    const db = new DatabaseSync(path.join(profile, 'engine-data', 'engine.sqlite'), { timeout: 30_000 } as never);
    db.prepare("INSERT OR REPLACE INTO items (account_id, tbl, pk, body) VALUES ('local', 'CustomerGraphs', ?, ?)").run(agent.graphId, JSON.stringify(agent));
    db.close();
  };

  /** A Chat turn of `agentId`, and what the model read of its tool once it ended. */
  async function turn(page: Page, agentId: string, prompt: string): Promise<string | null> {
    const from = vendor.calls.length;
    const status = await page.evaluate(async ([agent, text, headers]) => {
      const response = await fetch('/api/v1/generate-text-stream', { method: 'POST', headers: headers as Record<string, string>,
        body: JSON.stringify({ prompt: { prompt: text }, agentId: agent, aiConfig: { aiVendor: 'OPENAI', model: 'gpt-5.4-nano' }, conversationId: '', client: 'REACT_APP', generationId: crypto.randomUUID() }) });
      await response.text();
      return response.status;
    }, [agentId, prompt, HEADERS] as const);
    expect(status).toBe(200);
    return vendor.calls.slice(from).filter((c) => c.method === 'POST').map(toolResultIn).filter((result) => result !== null).at(-1) ?? null;
  }

  test('DeepWiki by its address: discovered, connected, its tool called by a Chat agent through the engine and the gateway, and removed', async () => {
    test.setTimeout(240_000);
    const { app, window, userDataDir } = await launch();
    const discovered = await api<{ ok: boolean; tools: { name: string }[] }>(window, 'POST', '/connectors/mcp/discover', { serverUrl: DEEPWIKI, credentialRef: '', headers: {} });
    expect(discovered).toMatchObject({ status: 200, body: { ok: true } });
    const tools = discovered.body.tools.filter((t) => t.name === 'read_wiki_structure');
    expect(tools).toHaveLength(1);
    const connected = await api(window, 'POST', '/connectors/mcp/connect', { serverUrl: DEEPWIKI, label: 'DeepWiki live', credentialRef: '', headers: {}, tools });
    expect(connected.status).toBe(200);
    const id = (connected.body as { connector: { id: string } }).connector.id;
    await window.reload();
    await pageReady(window);
    await splashGone(window);
    await expect(window.getByText('DeepWiki live').first()).toBeVisible({ timeout: 30_000 });
    await screenshot(app, path.join(shots(), 'gateway-live-deepwiki-listed.png'));

    keep(userDataDir, agentWith('GRdeepwiki', `${id}_read_wiki_structure`));
    calls = { name: `${id}_read_wiki_structure`, arguments: { repoName: 'modelcontextprotocol/typescript-sdk' } };
    const read = await turn(window, 'GRdeepwiki', 'USE DeepWiki');
    expect(read).toBeTruthy();
    expect(read).not.toMatch(/could not be called|failed to reach/);
    expect(read!.length).toBeGreaterThan(50);
    fs.writeFileSync(path.join(shots(), 'gateway-live-deepwiki-chat-result.txt'), read!);
    const gateway = (await logLines(app)).filter((line) => line.event === 'connector gateway');
    expect(gateway.length).toBeGreaterThan(2);
    expect(JSON.stringify(gateway)).not.toMatch(/deepwiki|typescript-sdk|read_wiki/i);
    fs.writeFileSync(path.join(shots(), 'gateway-live-deepwiki-log.json'), JSON.stringify(gateway, null, 2));

    expect((await api(window, 'DELETE', `/connectors/${id}`)).status).toBe(200);
    expect(((await api<{ connectors: { id: string }[] }>(window, 'GET', '/connectors')).body.connectors).map((c) => c.id)).not.toContain(id);
  });

  test("an API description by its address: previewed, one operation imported, and its GET called by a Chat agent", async () => {
    test.setTimeout(240_000);
    const { window, userDataDir } = await launch();
    const previewed = await api<{ ok: boolean; operations: { name: string; method: string; path: string; parameters: { properties: Record<string, unknown> } }[] }>(window, 'POST', '/connectors/openapi/preview', { specUrl: PETSTORE_SPEC });
    expect(previewed).toMatchObject({ status: 200, body: { ok: true } });
    const get = previewed.body.operations.find((op) => op.method === 'GET' && op.path === '/store/inventory')!;
    expect(get).toBeTruthy();
    const imported = await api(window, 'POST', '/connectors/openapi/import', { specUrl: PETSTORE_SPEC, credentialRef: '', operations: [get] });
    expect(imported.status).toBe(200);
    keep(userDataDir, agentWith('GRpets', get.name));
    calls = { name: get.name, arguments: {} };
    const read = await turn(window, 'GRpets', 'USE the petstore');
    expect(read).toBeTruthy();
    expect(read).not.toMatch(/could not be called|failed to reach|returned HTTP/);
    expect(Object.keys(JSON.parse(read!)).length).toBeGreaterThan(0);
    fs.writeFileSync(path.join(shots(), 'gateway-live-petstore-chat-result.txt'), read!);
    const id = (imported.body as { connector: { id: string } }).connector.id;
    expect((await api(window, 'DELETE', `/connectors/${id}`)).status).toBe(200);
  });

  test('a server at a private address is put to the person before anything is sent there; Deny sends nothing', async () => {
    test.setTimeout(120_000);
    const { app, window } = await launch();
    const asked = api(window, 'POST', '/connectors/mcp/discover', { serverUrl: 'https://10.200.200.200/mcp', credentialRef: '', headers: {} });
    const dialog = await windowTitled(app, connectorAddressTitle({ viaProxy: false }), 60_000);
    await expect(dialog.getByTestId('address')).toHaveText('https://10.200.200.200');
    await dialog.screenshot({ path: path.join(shots(), 'gateway-live-private-address-dialog.png') });
    await refuse(dialog, 'Deny');
    expect(await asked).toMatchObject({ status: 200, body: { ok: false, code: 'CONNECTOR_ADDRESS_NOT_ALLOWED', params: { address: 'https://10.200.200.200' } } });
    expect((await logLines(app)).filter((line) => line.event === 'connector gateway' && line.status !== 403)).toEqual([]);
  });
});
