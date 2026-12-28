import { expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { execFileSync } from 'child_process';
import { FakeServer } from '../fake-server/fakeServer';
import { FakeOpenAi } from '../fake-vendor/openai';
import { closeApp, launchApp, LaunchedApp, LIVE, realEngineEnv } from './app';

/** A fake key, made of repeats so no secret scanner takes it for a real one. */
const KEY = `sk-e2e-${'s'.repeat(24)}`;

interface EngineProbe {
  __unbiaseRunner?: {
    engine(): { state: { kind: string; version?: string }; pid: number | null; runActive: boolean } | null;
    engineCall(method: string, apiPath: string, body?: unknown): Promise<{ status: number; body: string }>;
  };
}

const engineOf = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as EngineProbe).__unbiaseRunner!.engine());
const engineCall = (app: ElectronApplication, method: string, apiPath: string, body?: unknown) =>
  app.evaluate((_electron, [m, p, b]) => (globalThis as unknown as EngineProbe).__unbiaseRunner!.engineCall(m as string, p as string, b), [method, apiPath, body] as const);

/** The command line of a process, or null once it has ended. */
function commandOf(pid: number): string | null {
  try {
    return execFileSync('ps', ['-o', 'command=', '-p', String(pid)]).toString().trim() || null;
  } catch {
    return null;
  }
}

/** Whether macOS holds the process to a Seatbelt profile. */
const isSandboxed = (python: string, pid: number) =>
  execFileSync(python, ['-c', `import ctypes; print(ctypes.CDLL(None).sandbox_check(${pid}, None, 0))`]).toString().trim() === '1';

test.describe('the real sidecar from this checkout (source mode), CI mode', () => {
  const env = realEngineEnv();
  test.skip(LIVE || !env, 'CI mode with the Mac venv only');

  let server: FakeServer;
  let vendor: FakeOpenAi;
  let launched: LaunchedApp | undefined;

  test.beforeEach(async () => {
    server = await new FakeServer().start();
    vendor = await new FakeOpenAi().start();
  });

  test.afterEach(async () => {
    await closeApp(launched?.app);
    launched = undefined;
    await vendor.stop();
    await server.stop();
  });

  test('starts the engine from genai-engine under its sandbox, a turn goes through the gateway with the key, and quit ends it', async () => {
    test.setTimeout(180_000);
    launched = await launchApp({
      startUrl: `${server.url}/`,
      env: {
        ...env!,
        GENFLOWLY_GATEWAY_OPENAI_URL: vendor.url,
        GENFLOWLY_TEST_GATEWAY_HTTP: '1',
        GENFLOWLY_TEST_VENDOR_KEYS: JSON.stringify({ 'llm:test/openai': KEY }),
      },
    });
    const { app } = launched;
    await expect.poll(async () => (await engineOf(app))?.state.kind, { timeout: 120_000 }).toBe('ready');
    expect((await engineOf(app))!.state.version).toMatch(/^\d+\.\d+\.\d+$/);
    const turn = await engineCall(app, 'POST', '/api/v1/generate-text-stream', {
      prompt: { prompt: 'Say hello.' }, aiConfig: { aiVendor: 'OPENAI', model: 'gpt-5.4-nano' }, client: 'REACT_APP', generationId: 'gen-src-1',
    });
    expect(turn.status).toBe(200);
    const frames = turn.body.split('\n').map((line) => line.trim()).filter(Boolean).map((line) => JSON.parse(line) as { t: string; v?: string; status?: string });
    expect(frames.filter((f) => f.t === 'c').map((f) => f.v).join('')).toBe('Hello from the fake.');
    expect(frames.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
    // The conversation's title and its memories may be asked for by now too.
    expect(vendor.calls[0].body).toContain('Say hello.');
    expect(new Set(vendor.calls.map((c) => `${c.url} ${c.authorization === `Bearer ${KEY}`}`))).toEqual(new Set(['/v1/responses true']));
    const { pid } = (await engineOf(app))!;
    expect(commandOf(pid!)).toMatch(/ -m hosts\.mac$/);
    expect(isSandboxed(env!.GENFLOWLY_ENGINE_PYTHON ?? 'python3', pid!)).toBe(true);
    await closeApp(app);
    launched = undefined;
    expect(commandOf(pid!)).toBeNull();
  });
});
