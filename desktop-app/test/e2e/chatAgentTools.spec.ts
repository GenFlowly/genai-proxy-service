import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { HOST_TOKEN_MARKER } from '../../src/facade/types';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { connectorAddressTitle } from '../../src/main/jobDialogs';
import { FakeOpenAi, toolResultIn } from '../fake-vendor/openai';
import { closeApp, launchApp, LaunchedApp, LIVE, localServerDialog, readToEnd, realEngineEnv, refuse, screenshotOnFailure, windowTitled } from './app';
import { engineRows, hasWebBuild, pageReady, pastFirstRun, UNREACHABLE_API, WEB_BUILD, WEB_BUILD_HELP } from './webBuild';

/*
 * A Chat agent's tools on this Mac (UA-831, UA-832), CI mode: the real Mac web build, the real sidecar in
 * its sandbox, a fake OpenAI behind the gateway that calls the agent's tool when the prompt says USE,
 * a real MCP server this Mac runs, and a remote one that wants a key. The person's two answers are
 * the real ones: Approve or Reject in the chat, then the app's own window about the server's
 * command line.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { startFakeMcpHttp } = require('../fake-mcp/http-server.js') as { startFakeMcpHttp(options?: { token?: string }): Promise<{ url: string; calls: { tool: string; arguments: unknown }[]; headers: Record<string, string>[]; close(): Promise<void> }> };

const KEY = `sk-e2e-${'t'.repeat(24)}`;
const HEADERS = { Authorization: `Bearer ${HOST_TOKEN_MARKER}`, 'Content-Type': 'application/json' };
const REMOTE_KEY = `remote-${'r'.repeat(24)}`;
const SAID = 'hello from this Mac';

interface AwaitingInput { type: string; request_id: string; label: string; args: Record<string, unknown> }
type Frame = { t: string; v?: unknown; status?: string };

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

test.describe("A Chat agent's tools on this Mac, with the engine in its sandbox, CI mode", () => {
  const engine = realEngineEnv();
  test.skip(LIVE || !engine, 'CI mode with the Mac venv only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let vendor: FakeOpenAi;
  let launched: LaunchedApp | undefined;

  test.beforeEach(async () => {
    vendor = await new FakeOpenAi({
      words: () => ['Done.'],
      tool: ({ body }) => {
        const offered = /"name": ?"(files_echo|fake_remote_echo)"/.exec(body)?.[1];
        return offered && body.includes('USE') ? { name: offered, arguments: { text: SAID } } : null;
      },
    }).start();
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
    await vendor.stop();
  });

  async function launch(): Promise<LaunchedApp> {
    launched = await launchApp({ env: {
      ...engine!, GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: UNREACHABLE_API,
      GENFLOWLY_GATEWAY_OPENAI_URL: vendor.url, GENFLOWLY_TEST_GATEWAY_HTTP: '1', GENFLOWLY_TEST_MCP_HTTP: '1', GENFLOWLY_TEST_VENDOR_KEYS: JSON.stringify({ 'llm:local/openai': KEY }),
    } });
    const { app, window } = launched;
    await expect.poll(() => app.evaluate(() => (globalThis as unknown as { __unbiaseRunner?: { engine(): { state: { kind: string } } | null } }).__unbiaseRunner!.engine()?.state.kind), { timeout: 120_000 }).toBe('ready');
    await pastFirstRun(app, window, true);
    await window.goto(`${APP_SCHEME_ORIGIN}/settings/connectors/connectors`);
    await pageReady(window);
    return launched;
  }

  function inEngine(profile: string, write: (db: DatabaseSync) => void): void {
    const db = new DatabaseSync(path.join(profile, 'engine-data', 'engine.sqlite'), { timeout: 30_000 } as never);
    write(db);
    db.close();
  }

  const keep = (profile: string, agent: ReturnType<typeof agentWith>) => inEngine(profile, (db) => {
    db.prepare("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', 'CustomerGraphs', ?, ?)").run(agent.graphId, JSON.stringify(agent));
  });

  /** Starts a turn as the page does, and gives what its stream has said so far. */
  async function startTurn(page: Page, agentId: string, prompt: string) {
    const from = vendor.calls.length;
    await page.evaluate(([agent, text, headers]) => {
      const seen: string[] = [];
      (window as unknown as { __turn: string[] }).__turn = seen;
      void (async () => {
        const response = await fetch('/api/v1/generate-text-stream', { method: 'POST', headers: headers as Record<string, string>,
          body: JSON.stringify({ prompt: { prompt: text }, agentId: agent, aiConfig: { aiVendor: 'OPENAI', model: 'gpt-5.4-nano' }, conversationId: '', client: 'REACT_APP', generationId: crypto.randomUUID() }) });
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
        let rest = '';
        for (let part = await reader.read(); !part.done; part = await reader.read()) {
          rest += part.value;
          const lines = rest.split('\n');
          rest = lines.pop()!;
          seen.push(...lines.filter((line) => line.trim()));
        }
      })();
    }, [agentId, prompt, HEADERS] as const);
    const frames = async () => (await page.evaluate(() => (window as unknown as { __turn: string[] }).__turn)).map((line) => JSON.parse(line) as Frame);
    const runId = async () => String((await frames()).find((f) => f.t === 'run')?.v);
    return {
      asked: async (): Promise<AwaitingInput> => {
        const question = async () => (await frames()).find((f) => f.t === 'ai')?.v as AwaitingInput | undefined;
        await expect.poll(async () => !!(await question()), { timeout: 60_000 }).toBe(true);
        return (await question())!;
      },
      answer: async (requestId: string, decision: 'approve' | 'reject') => {
        expect(await api(page, 'POST', `/runs/${await runId()}/resume`, { request_id: requestId, decision })).toEqual({ status: 200, body: { resumed: true } });
      },
      /** What the model read of the tool, once the turn ended; null when it never got a result. */
      ended: async (): Promise<string | null> => {
        await expect.poll(async () => (await frames()).some((f) => f.t === 'done'), { timeout: 90_000 }).toBe(true);
        return vendor.calls.slice(from).filter((c) => c.method === 'POST').map(toolResultIn).filter((result) => result !== null).at(-1) ?? null;
      },
      calls: () => vendor.calls.slice(from),
      frames,
    };
  }

  test('a server this Mac runs: its tool is offered with its arguments, the chat asks before it, and Reject, Deny and Allow each end as they say', async () => {
    test.setTimeout(300_000);
    const { app, window: page, userDataDir } = await launch();
    const added = await api<{ id: string; askBeforeAgentUse: boolean }>(page, 'POST', '/local-mcp-servers', { name: 'files', command: process.execPath, args: [path.join(__dirname, '../fake-mcp/server.js')], secretNames: [] });
    expect(added).toMatchObject({ status: 201, body: { askBeforeAgentUse: true } });
    const tested = page.evaluate((id) => (window as unknown as { unbiaseCode: { testLocalServer(id: string): Promise<unknown> } }).unbiaseCode.testLocalServer(id), added.body.id);
    const testing = await localServerDialog(app, 'files');
    await readToEnd(testing);
    await testing.getByRole('button', { name: 'Allow once' }).click();
    expect(await tested).toMatchObject({ tools: ['secret_present', 'echo', 'fail'], reported: true });
    keep(userDataDir, agentWith('GRfiles', 'files_echo'));

    const rejected = await startTurn(page, 'GRfiles', 'USE it, then I reject');
    const question = await rejected.asked();
    expect(question).toMatchObject({ type: 'tool_approval', label: 'files · echo', args: { text: SAID } });
    const offered = JSON.parse(rejected.calls().find((c) => c.body.includes('files_echo'))!.body) as { tools: { name?: string; parameters?: object; function?: { name: string; parameters: object } }[] };
    const echo = offered.tools.map((t) => t.function ?? t).find((t) => t.name === 'files_echo');
    expect(echo?.parameters).toMatchObject({ properties: { text: { type: 'string' } } });
    await rejected.answer(question.request_id, 'reject');
    expect(await rejected.ended()).toBeNull();

    const denied = await startTurn(page, 'GRfiles', 'USE it, then I deny');
    await denied.answer((await denied.asked()).request_id, 'approve');
    await refuse(await localServerDialog(app, 'files', 60_000), 'Deny');
    const refusal = await denied.ended();
    expect(refusal).toContain('files');
    expect(refusal).not.toContain(SAID);

    await page.evaluate((id) => (window as unknown as { unbiaseCode: { askAgain(kind: string, id: string): Promise<unknown> } }).unbiaseCode.askAgain('local', id), added.body.id);
    const allowed = await startTurn(page, 'GRfiles', 'USE it, then I allow');
    await allowed.answer((await allowed.asked()).request_id, 'approve');
    const window = await localServerDialog(app, 'files', 60_000);
    await readToEnd(window);
    await window.getByRole('button', { name: 'Always allow' }).click();
    expect(await allowed.ended()).toContain(SAID);

    const changed = await api(page, 'PUT', `/local-mcp-servers/${added.body.id}`, { name: 'files', command: process.execPath, args: [path.join(__dirname, '../fake-mcp/server.js')], askBeforeAgentUse: false });
    expect(changed).toMatchObject({ status: 200, body: { askBeforeAgentUse: false } });
    const unasked = await startTurn(page, 'GRfiles', 'USE it without asking');
    expect(await unasked.ended()).toContain(SAID);
    expect(JSON.stringify(await unasked.frames())).not.toContain('tool_approval');
    expect(engineRows(userDataDir, "SELECT json_extract(body, '$.askBeforeAgentUse') AS asks FROM items WHERE tbl = 'CustomerLocalMcpServers'")).toEqual([{ asks: 0 }]);
  });

  test('a remote connector with a key: its tool answers, the server had the key and the model, the engine and the page never did, nor another address the connector was moved to', async () => {
    test.setTimeout(240_000);
    const remote = await startFakeMcpHttp({ token: REMOTE_KEY });
    const moved = await startFakeMcpHttp({ token: REMOTE_KEY });
    try {
      const { app, window: page, userDataDir } = await launch();
      const headers = { Authorization: 'Bearer {{credential.token}}' };
      expect((await api(page, 'POST', '/tool-credentials', { toolType: 'FAKE', authType: 'api_key', credentials: { token: REMOTE_KEY }, addresses: [remote.url] })).status).toBe(200);
      const found = await api<{ tools: { name: string }[] }>(page, 'POST', '/connectors/mcp/discover', { serverUrl: remote.url, credentialRef: 'FAKE', headers });
      const tools = found.body.tools.filter((t) => t.name === 'echo');
      expect((await api(page, 'POST', '/connectors/mcp/connect', { serverUrl: remote.url.replace('http:', 'https:'), label: 'Fake remote', credentialRef: 'FAKE', headers, tools })).status).toBeLessThan(300);
      // The engine takes an https address only; the fake speaks http, on this Mac's own loopback, and the app calls the connector's `originRef`.
      inEngine(userDataDir, (db) => db.prepare("UPDATE items SET body = json_set(body, '$.originRef', ?) WHERE tbl = 'CustomerTools'").run(remote.url));
      keep(userDataDir, agentWith('GRremote', 'fake_remote_echo'));
      remote.headers.length = 0;

      const turn = await startTurn(page, 'GRremote', 'USE the remote one');
      expect(await turn.ended()).toContain(SAID);
      expect(remote.calls).toEqual([{ tool: 'echo', arguments: expect.objectContaining({ text: SAID }) }]);
      expect(remote.headers.length).toBeGreaterThan(0);
      expect(remote.headers.every((h) => h.authorization === `Bearer ${REMOTE_KEY}`)).toBe(true);

      expect(JSON.stringify([vendor.calls, await turn.frames()])).not.toContain(REMOTE_KEY);
      const read = fs.readdirSync(userDataDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile() && (entry.parentPath.includes('engine') || entry.name.endsWith('.log')));
      expect(read.length).toBeGreaterThan(0);
      for (const entry of read) expect([entry.name, fs.readFileSync(path.join(entry.parentPath, entry.name)).includes(REMOTE_KEY)]).toEqual([entry.name, false]);

      // The account says the connector is somewhere else now, as a pull writes it: its key goes there only once the person allows it (UA-663).
      inEngine(userDataDir, (db) => db.prepare("UPDATE items SET body = json_set(body, '$.originRef', ?) WHERE tbl = 'CustomerTools'").run(moved.url));
      const refused = await startTurn(page, 'GRremote', 'USE the remote one, moved');
      const window = await windowTitled(app, connectorAddressTitle({ isPublic: true, viaProxy: false }), 60_000);
      await expect(window.getByTestId('address')).toHaveText(new URL(moved.url).origin);
      await expect(window.getByTestId('key-goes-to')).toHaveText(new URL(remote.url).origin);
      await refuse(window, 'Deny');
      expect(await refused.ended()).toContain(`chose Deny for sending this connector's key to ${new URL(moved.url).origin}`);
      expect([moved.headers, moved.calls, remote.calls.length]).toEqual([[], [], 1]);
    } finally {
      await remote.close();
      await moved.close();
    }
  });
});
