import { expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import fs from 'fs';
import path from 'path';
import { toFacadeRequest } from '../../src/facade/facade';
import { buildRoutes, matchPath, matchRoute } from '../../src/facade/routes';
import type { HostIdentity, Route } from '../../src/facade/types';
import { FakeServer } from '../fake-server/fakeServer';
import { APP_DIR, closeApp, launchApp, LaunchedApp, LIVE, realEngineEnv } from './app';

const ENDPOINTS = path.join(APP_DIR, '..', 'genai-react-app', 'src', 'config', 'endpoints.ts');

interface RelayProbe {
  __unbiaseRunner?: {
    engine(): { state: { kind: string } } | null;
    facadeCall(method: string, apiPath: string, body?: unknown): Promise<{ status: number; body: string; headers: Record<string, string> }>;
    relayRoutes(): { engine: string[]; table: string[]; calls: number };
  };
}

const engineState = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as RelayProbe).__unbiaseRunner!.engine()?.state.kind);
const facadeCall = (app: ElectronApplication, method: string, apiPath: string, body?: unknown) =>
  app.evaluate((_electron, [m, p, b]) => (globalThis as unknown as RelayProbe).__unbiaseRunner!.facadeCall(m as string, p as string, b), [method, apiPath, body] as const);
const relayRoutes = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as RelayProbe).__unbiaseRunner!.relayRoutes());

/** Every call the web app makes, from its endpoints.ts: each template below /api/v1, its interpolations filled, with each method the route table gives it. */
/** Who the app is in CI mode: the stub page signs it in as the test account. */
const TEST_ACCOUNT: HostIdentity = { mode: 'signedIn', user: { id: 'test', name: 'Test account' } };

/** The route table's line a call takes as the test account, with nothing known on this Mac: the one the facade takes. */
async function lineOf(method: string, apiPath: string): Promise<Route | null> {
  const request = toFacadeRequest(new Request(`unbiase-app://app/api${apiPath}`, { method, ...(method !== 'GET' && method !== 'DELETE' && { body: '{}' }) }), TEST_ACCOUNT);
  return (await matchRoute(buildRoutes(), request))?.route ?? null;
}

function webCalls(): { method: string; path: string; pattern: string }[] {
  const source = fs.readFileSync(ENDPOINTS, 'utf8');
  const routes = buildRoutes().filter((route) => route.pattern !== '/v1/*');
  const calls = new Map<string, { method: string; path: string; pattern: string }>();
  for (const match of source.matchAll(/\$\{BASE\}\$\{API_PREFIX\}([^`]*)`/g)) {
    const filled = `/v1${match[1].replace(/\$\{[^}]*\}/g, 'p1').split('?')[0]}`;
    for (const route of routes.filter((r) => matchPath(r.pattern, filled))) {
      const method = route.method === '*' ? 'GET' : route.method;
      calls.set(`${method} ${filled}`, { method, path: filled, pattern: route.pattern });
    }
  }
  return [...calls.values()].sort((a, b) => `${a.method} ${a.path}`.localeCompare(`${b.method} ${b.path}`));
}

test.describe('the facade relays the page\'s calls to the real sidecar (UA-610), CI mode', () => {
  const env = realEngineEnv();
  test.skip(LIVE || !env, 'CI mode with the Mac venv only');

  let server: FakeServer;
  let launched: LaunchedApp | undefined;

  test.beforeEach(async () => { server = await new FakeServer().start(); });
  test.afterEach(async () => {
    await closeApp(launched?.app);
    launched = undefined;
    await server.stop();
  });

  test('every endpoint of the web app reaches the sidecar; only the release feed and the cloud-only routes stay in Electron', async () => {
    test.setTimeout(240_000);
    launched = await launchApp({ startUrl: `${server.url}/`, env: { ...env! } });
    const { app } = launched;
    await expect.poll(() => engineState(app), { timeout: 120_000 }).toBe('ready');
    const calls = webCalls();
    expect(calls.length).toBeGreaterThan(100);
    const statuses: Record<string, number> = {};
    const notRelayed: string[] = [];
    const relayedFromElectron: string[] = [];
    let stayed = 0;
    for (const call of calls) {
      const before = (await relayRoutes(app)).calls;
      const answer = await facadeCall(app, call.method, `/api${call.path}`, call.method === 'GET' || call.method === 'DELETE' ? undefined : {});
      const relayed = (await relayRoutes(app)).calls - before;
      statuses[`${call.method} ${call.path}`] = answer.status;
      const line = await lineOf(call.method, call.path);
      const stays = line?.class === 'public' || !!line?.cloud;
      if (stays) stayed += 1;
      if (stays && relayed) relayedFromElectron.push(`${call.method} ${call.path}`);
      if (!stays && relayed !== 1) notRelayed.push(`${call.method} ${call.path}`);
    }
    expect(notRelayed).toEqual([]);
    expect(relayedFromElectron).toEqual([]);
    expect(stayed).toBeGreaterThan(10);
    expect(Object.values(statuses).filter((status) => status >= 500 && status !== 503)).toEqual([]);
    const { engine, table } = await relayRoutes(app);
    expect(engine).toEqual(expect.arrayContaining(['POST /v1/generate-text-stream', 'POST /v1/generate-text', 'POST /v1/generations/cancel']));
    expect(engine.some((key) => key.startsWith('GET /v1/runs/'))).toBe(true);
    test.info().annotations.push({ type: 'relay', description: `${engine.length} answered by the sidecar, ${table.length} by the route table (fallback)` });
    await test.info().attach('relay routes.json', { body: JSON.stringify({ engine, table, statuses }, null, 2), contentType: 'application/json' });
    if (process.env.E2E_RELAY_REPORT) fs.writeFileSync(process.env.E2E_RELAY_REPORT, JSON.stringify({ engine, table, statuses }, null, 2));
  });
});
