import { expect, Page, test } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { PLANTED_SECRET, TestHome } from '../helpers/agentHome';
import { FakeServer } from '../fake-server/fakeServer';
import { closeApp, launchApp, LaunchedApp, LIVE, screenshotOnFailure } from './app';
import { logLines } from './webBuild';

/*
 * The coding agents' own connections (P-UA-57: UA-953, UA-954, UA-943), CI mode: a fake home with
 * Claude Code's files, a fake `claude` that prints its status list as Claude Code 2.1.352 does, and
 * the bridge as the Connectors page calls it. Hidden throughout.
 */

function bridge(page: Page, call: string, ...args: unknown[]): Promise<unknown> {
  return page.evaluate(([name, values]) => (window as unknown as { unbiaseCode: Record<string, (...a: unknown[]) => Promise<unknown>> })
    .unbiaseCode[name as string](...(values as unknown[])), [call, args] as const);
}

interface Listing {
  unbiase: { connectors?: unknown[]; error?: string };
  harnesses: { harness: string; error?: string; statusError?: string; connections: { id: string; name: string; kind: string; scope: string; status: string; on: boolean; holder: string; envNames: string[] }[] }[];
}

test.describe("the coding agents' own connections, CI mode", () => {
  test.skip(LIVE, 'CI mode only');

  let server: FakeServer;
  let home: TestHome;
  let launched: LaunchedApp | undefined;

  test.beforeEach(async () => {
    server = await new FakeServer().start();
    home = new TestHome();
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
    await server.stop();
    home.cleanup();
  });

  test("lists Claude Code's connections with their status, never a value, and turns one off and on again in the store", async () => {
    const repo = home.dir('code/repo');
    home.file('.claude.json', {
      mcpServers: { grafana: { type: 'stdio', command: 'docker', args: ['run', '-i', 'mcp/grafana'], env: { GRAFANA_TOKEN: PLANTED_SECRET } } },
      projects: { [repo]: { mcpServers: { 'linear-server': { type: 'http', url: 'https://mcp.linear.app/mcp' } } } },
      claudeAiMcpEverConnected: ['claude.ai Claude Docs'],
      cachedChromeExtensionInstalled: true,
    });
    home.file('.claude/.credentials.json', { claudeAiOauth: { accessToken: PLANTED_SECRET } });
    const claude = home.script('claude', [
      `if [ "$1 $2" != "mcp list" ]; then echo "2.1.352 (Claude Code)"; exit 0; fi`,
      'echo "Checking MCP server health…"',
      'echo',
      'echo "claude.ai Claude Docs: https://api.anthropic.com/v1/pages/mcp - ✔ Connected"',
      'echo "grafana: docker run -i mcp/grafana - ✔ Connected"',
      `if [ "$PWD" = "${repo}" ]; then echo "linear-server: https://mcp.linear.app/mcp (HTTP) - ! Needs authentication"; fi`,
    ].join('\n'));

    launched = await launchApp({
      startUrl: `${server.url}/`,
      env: { GENFLOWLY_AGENT_SOURCES_HOME: home.root, GENFLOWLY_CLI_PATH_CLAUDE_CODE: claude },
    });
    const page = launched.window;
    // Settings' own calls: from any other page of our site they are refused.
    await expect(bridge(page, 'agentConnections')).rejects.toThrow('Refused');
    await expect(bridge(page, 'setAgentConnectionOn', 'claude-code:user:grafana', false)).rejects.toThrow('Refused');
    await page.goto(`${server.url}/settings/connectors/connectors`);

    const listing = (await bridge(page, 'agentConnections')) as Listing;
    expect(listing.harnesses.map((h) => h.harness)).toEqual(['claude-code']);
    const [claudeCode] = listing.harnesses;
    expect(claudeCode.error).toBeUndefined();
    expect(claudeCode.statusError).toBeUndefined();
    expect(claudeCode.connections.map(({ name, kind, scope, status, on, holder }) => ({ name, kind, scope, status, on, holder }))).toEqual([
      { name: 'grafana', kind: 'mac', scope: 'user', status: 'connected', on: true, holder: 'claude-code' },
      { name: 'linear-server', kind: 'remote', scope: 'folder', status: 'needs_sign_in', on: true, holder: 'claude-code' },
      { name: 'claude.ai Claude Docs', kind: 'account', scope: 'account', status: 'connected', on: true, holder: 'claude-code' },
      { name: 'Claude in Chrome', kind: 'chrome', scope: 'app', status: 'connected', on: true, holder: 'claude-code' },
    ]);
    expect(claudeCode.connections[0].envNames).toEqual(['GRAFANA_TOKEN']);
    expect(listing.unbiase).toBeDefined();
    expect(JSON.stringify(listing)).not.toContain(PLANTED_SECRET);

    const grafana = claudeCode.connections[0];
    expect(await bridge(page, 'setAgentConnectionOn', grafana.id, false)).toEqual({ id: grafana.id, on: false });
    const store = path.join(launched.userDataDir, 'agent-data', 'index.sqlite');
    const rows = () => {
      const db = new DatabaseSync(store, { readOnly: true });
      try {
        return db.prepare('select account_id, connection_id, off from build_agent_connection_changes').all();
      } finally {
        db.close();
      }
    };
    // Only the change, under the account the app is signed in as (the fake server's), no other partition.
    const identity = (await bridge(page, 'identity')) as { mode: string; user?: { id: string } };
    expect(identity.mode).toBe('signedIn');
    expect(rows()).toEqual([{ account_id: identity.user!.id, connection_id: grafana.id, off: 1 }]);
    const off = (await bridge(page, 'agentConnections')) as Listing;
    expect(off.harnesses[0].connections.find((c) => c.id === grafana.id)!.on).toBe(false);

    await expect(bridge(page, 'setAgentConnectionOn', 'claude-code:user:not-there', false)).rejects.toThrow('Not a connection of a coding agent on this Mac.');
    await expect(bridge(page, 'setAgentConnectionOn', 'docker run evil', false)).rejects.toThrow('Not a connection of a coding agent on this Mac.');

    expect(await bridge(page, 'setAgentConnectionOn', grafana.id, true)).toEqual({ id: grafana.id, on: true });
    expect(rows()).toEqual([]);

    const log = await logLines(launched.app);
    expect(log.filter((line) => line.event === 'agent connection set').map(({ connection, on }) => ({ connection, on }))).toEqual([
      { connection: grafana.id, on: false },
      { connection: grafana.id, on: true },
    ]);
    const logText = fs.readFileSync(path.join(await launched.app.evaluate(() => (globalThis as unknown as { __unbiaseRunner: { logs: string } }).__unbiaseRunner.logs), 'runner.log'), 'utf8');
    expect(logText).not.toContain(PLANTED_SECRET);
  });
});
