import { expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { FakeServer } from '../fake-server/fakeServer';
import { fakeStarts, makeFakeEngine } from '../fake-engine';
import { closeApp, launchApp, LaunchedApp, LIVE } from './app';

/** A fake key, made of repeats so no secret scanner takes it for a real one. */
const KEY = `sk-e2e-${'e'.repeat(24)}`;

interface EngineProbe {
  __unbiaseRunner?: {
    engine(): { state: { kind: string }; pid: number | null; runActive: boolean } | null;
    engineCall(method: string, apiPath: string, body?: unknown): Promise<{ status: number; body: string }>;
    logs: string;
  };
}

const engineOf = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as EngineProbe).__unbiaseRunner!.engine());
const engineCall = (app: ElectronApplication, method: string, apiPath: string, body?: unknown) =>
  app.evaluate((_electron, [m, p, b]) => (globalThis as unknown as EngineProbe).__unbiaseRunner!.engineCall(m as string, p as string, b), [method, apiPath, body] as const);

test.describe('the engine sidecar in the app (UA-605, UA-606, UA-607), CI mode, with the fake sidecar', () => {
  test.skip(LIVE, 'CI mode only');

  let server: FakeServer;
  let vendor: http.Server;
  let seen: { url: string; authorization: string | undefined }[];
  let engineDir: string;
  let launched: LaunchedApp | undefined;

  test.beforeEach(async () => {
    server = await new FakeServer().start();
    seen = [];
    vendor = http.createServer((req, res) => {
      seen.push({ url: req.url ?? '', authorization: req.headers.authorization });
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: {"delta":"Hel"}\n\n');
        setTimeout(() => res.end('data: {"delta":"lo"}\n\ndata: [DONE]\n\n'), 50);
      });
    });
    await new Promise<void>((resolve) => vendor.listen(0, '127.0.0.1', () => resolve()));
    engineDir = makeFakeEngine(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'unbiase-e2e-engine-')));
  });

  test.afterEach(async () => {
    await closeApp(launched?.app);
    launched = undefined;
    vendor.closeAllConnections();
    vendor.close();
    await server.stop();
    fs.rmSync(engineDir, { recursive: true, force: true });
  });

  async function launch(): Promise<LaunchedApp> {
    launched = await launchApp({
      startUrl: `${server.url}/`,
      env: {
        GENFLOWLY_TEST_ENGINE_DIR: engineDir,
        GENFLOWLY_TEST_ENGINE_VERSION: '1.0.0',
        GENFLOWLY_GATEWAY_OPENAI_URL: `http://127.0.0.1:${(vendor.address() as AddressInfo).port}`,
        GENFLOWLY_TEST_GATEWAY_HTTP: '1',
        // The stub page signs the app in as the test account, whose partition is its id.
        GENFLOWLY_TEST_VENDOR_KEYS: JSON.stringify({ 'llm:test/openai': KEY }),
      },
    });
    await expect.poll(async () => (await engineOf(launched!.app))?.state.kind, { timeout: 30_000 }).toBe('ready');
    return launched;
  }

  test('starts the sidecar under its sandbox, the token on stdin only, and a turn goes through the gateway with the key added', async () => {
    const { app, userDataDir } = await launch();
    const dataDir = path.join(userDataDir, 'engine-data');
    const [start] = fakeStarts(dataDir);
    expect(start.argv).toEqual(['-m', 'hosts.mac']);
    expect(start.tokenLeaked).toBe(false);

    const identity = JSON.parse((await engineCall(app, 'GET', '/api/v1/test/identity')).body);
    expect(identity).toMatchObject({ identity: { mode: 'signedIn', partition: 'test', user: { id: 'test', name: 'Test account' } }, partitionHeader: 'test' });

    const turn = await engineCall(app, 'POST', '/api/v1/test/turn', { model: 'gpt-5.4-nano', stream: true });
    expect(turn.status).toBe(200);
    expect(turn.body).toBe('data: {"delta":"Hel"}\n\ndata: {"delta":"lo"}\n\ndata: [DONE]\n\n');
    expect(seen).toEqual([{ url: '/v1/chat/completions', authorization: `Bearer ${KEY}` }]);
    await expect.poll(async () => (await engineOf(app))?.runActive).toBe(false);

    // Under the profile the sidecar reaches its host socket but nothing on TCP.
    const unsigned = JSON.parse((await engineCall(app, 'POST', '/api/v1/test/host', { method: 'GET', path: '/host/keys', sign: false })).body);
    expect(unsigned.status).toBe(401);
    const noPartition = JSON.parse((await engineCall(app, 'POST', '/api/v1/test/host', { method: 'GET', path: '/host/keys', partition: null })).body);
    expect(noPartition.status).toBe(400);
    const signed = JSON.parse((await engineCall(app, 'POST', '/api/v1/test/host', { method: 'GET', path: '/host/keys' })).body);
    expect(signed).toMatchObject({ status: 200 });
    expect(JSON.parse(signed.body)).toEqual({ keys: [{ namespace: 'llm', vendor: 'openai' }] });

    const logs = path.join(userDataDir, 'logs');
    const text = ['runner.log', 'engine.log'].map((name) => (fs.existsSync(path.join(logs, name)) ? fs.readFileSync(path.join(logs, name), 'utf8') : '')).join('\n');
    expect(text).toContain('"event":"gateway","vendor":"openai","method":"POST","status":200');
    expect(text).not.toContain(KEY);
  });

  test('a sidecar killed mid-turn is restarted on its own, and the next turn completes', async () => {
    const { app, userDataDir } = await launch();
    const { pid } = (await engineOf(app))!;
    const cut = engineCall(app, 'POST', '/api/v1/test/turn', { stream: true }).catch((error: Error) => ({ status: 0, body: error.message }));
    process.kill(pid!, 'SIGKILL');
    await cut;
    // The app may hear of the exit after the cut call: until then it is `ready` with the killed one.
    await expect.poll(async () => {
      const engine = await engineOf(app);
      return engine?.state.kind === 'ready' && engine.pid !== null && engine.pid !== pid;
    }, { timeout: 30_000 }).toBe(true);
    expect(fakeStarts(path.join(userDataDir, 'engine-data'))).toHaveLength(2);
    const turn = await engineCall(app, 'POST', '/api/v1/test/turn', { stream: true });
    expect(turn.status).toBe(200);
    expect(turn.body).toContain('[DONE]');
  });

  test('quitting the app ends the sidecar', async () => {
    const { app } = await launch();
    const { pid } = (await engineOf(app))!;
    await closeApp(app);
    launched = undefined;
    expect(() => process.kill(pid!, 0)).toThrow();
  });
});
