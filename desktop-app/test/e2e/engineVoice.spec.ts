import { expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { FakeServer } from '../fake-server/fakeServer';
import { FakeOpenAi } from '../fake-vendor/openai';
import { closeApp, launchApp, LaunchedApp, LIVE, realEngineEnv } from './app';

/** A fake key, made of repeats so no secret scanner takes it for a real one. */
const KEY = `sk-e2e-${'v'.repeat(24)}`;

interface Probe {
  __unbiaseRunner?: {
    engine(): { state: { kind: string } } | null;
    facadeCall(method: string, apiPath: string, body?: unknown): Promise<{ status: number; body: string }>;
  };
}

const engineState = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as Probe).__unbiaseRunner!.engine()?.state.kind);
const facadeCall = (app: ElectronApplication, method: string, apiPath: string, body?: unknown) =>
  app.evaluate((_electron, [m, p, b]) => (globalThis as unknown as Probe).__unbiaseRunner!.facadeCall(m as string, p as string, b), [method, apiPath, body] as const);

test.describe('voice through the engine sidecar and the gateway (UA-621), CI mode', () => {
  const engine = realEngineEnv();
  test.skip(LIVE || !engine, 'CI mode with the Mac venv only');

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

  async function launch(keys: Record<string, string>): Promise<ElectronApplication> {
    launched = await launchApp({
      startUrl: `${server.url}/`,
      env: { ...engine!, GENFLOWLY_GATEWAY_OPENAI_URL: vendor.url, GENFLOWLY_TEST_GATEWAY_HTTP: '1', GENFLOWLY_TEST_VENDOR_KEYS: JSON.stringify(keys) },
    });
    await expect.poll(() => engineState(launched!.app), { timeout: 120_000 }).toBe('ready');
    return launched.app;
  }

  test("the page's client secret and WebRTC offer go to the vendor from the sidecar, the account's key added by the gateway", async () => {
    test.setTimeout(240_000);
    const app = await launch({ 'llm:test/openai': KEY });
    const secret = await facadeCall(app, 'POST', '/api/v1/voice/client-secret', { model: 'gpt-realtime-2.1', instructions: 'Be brief.', voice: 'marin' });
    expect([secret.status, JSON.parse(secret.body)]).toEqual([200, { value: 'ek_fake_secret', expiresAt: 1999999999, model: 'gpt-realtime-2.1' }]);
    const offer = await facadeCall(app, 'POST', '/api/v1/voice/calls', { sdp: 'v=0 offer', model: 'gpt-realtime-2.1', instructions: 'Be brief.' });
    expect([offer.status, JSON.parse(offer.body)]).toEqual([200, { sdp: 'v=0 fake answer', callId: 'rtc_fake1' }]);
    expect(vendor.calls.map((call) => [call.url, call.authorization === `Bearer ${KEY}`])).toEqual([['/v1/realtime/client_secrets', true], ['/v1/realtime/calls', true]]);
    expect(JSON.parse(vendor.calls[0].body)).toEqual({ session: { type: 'realtime', model: 'gpt-realtime-2.1', instructions: 'Be brief.', audio: { output: { voice: 'marin' } } } });
    expect(vendor.calls[1].body).toContain('v=0 offer');
  });

  test('without an OpenAI key on this Mac the client secret is refused with its code, and nothing reaches the vendor', async () => {
    test.setTimeout(240_000);
    const app = await launch({});
    const secret = await facadeCall(app, 'POST', '/api/v1/voice/client-secret', { model: 'gpt-realtime-2.1', instructions: 'Be brief.' });
    expect([secret.status, JSON.parse(secret.body)]).toEqual([422, { code: 'VOICE_NO_OPENAI_KEY' }]);
    expect(vendor.calls).toEqual([]);
  });
});
