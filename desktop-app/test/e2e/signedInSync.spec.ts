import { expect, test } from '@playwright/test';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { BuildStore } from '../../src/store/buildStore';
import { FakeServer, RecordedRequest } from '../fake-server/fakeServer';
import { vendorGuard, VendorGuard } from '../security/vendorGuard';
import { FakeSyncServer } from '../sync/fakeSyncServer';
import { closeApp, launchApp, LaunchedApp, LIVE, screenshot, screenshotOnFailure, screenshotsDir, windowPresence } from './app';
import { fakeCliEnv, hasWebBuild, identityOf, pageReady, rows, syncStatus, testSignIn, WEB_BUILD, WEB_BUILD_HELP } from './webBuild';

/*
 * The signed-in sync (UA-466), CI mode: the Mac web build against the fake server, whose sync
 * route is the fake sync server's. The app signs in through the identity service's test hook,
 * attaches this Mac's data, pushes, pulls, resolves a title changed on both sides by the later
 * write, and catches up after the server was away. Hidden throughout.
 */

const USER = { id: '11111111-1111-4111-8111-111111111111', name: 'Neel K', email: 'n@example.com' };
const TOKEN = 'e2e-sync-token-1';
const ACCOUNT = `${APP_SCHEME_ORIGIN}/settings/mac-app/account`;

/** The fake server answering as our API does to a signed-in page, with the sync route mounted. */
function mountApi(server: FakeServer, sync: FakeSyncServer): void {
  const forward = (request: RecordedRequest) => {
    const answer = sync.respond({ method: request.method, query: new URLSearchParams(request.query), headers: request.headers, body: request.body });
    return answer ? { status: answer.status, json: answer.body } : { status: 500, json: { code: 'LOST' } };
  };
  server.route('GET /api/v1/sync/build', forward);
  server.route('POST /api/v1/sync/build', forward);
  server.route('POST /api/v1/onboard', () => ({ json: { customerId: USER.id, customerName: USER.name, onboardingCompleted: true, aiConfigPreferences: {} } }));
  server.route('GET /api/v1/profile', () => ({ json: { customerId: USER.id, name: USER.name, email: USER.email, isDiscoverable: false } }));
  server.route('GET /api/v1/agents', () => ({ json: { agents: [] } }));
  server.route('GET /api/v1/providers', () => ({ json: { providers: [] } }));
}

test.describe('Signed-in sync (UA-466), CI mode', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(LIVE, 'CI mode only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let guard: VendorGuard;
  let profile: string;
  let server: FakeServer;
  let sync: FakeSyncServer;
  let launched: LaunchedApp | undefined;
  let localConversationId = '';
  let serverConversationId = '';
  /** Conversations seeded without a title: the title route names an untitled one once, so each conflict gets its own. */
  const untitled: string[] = [];

  const app = () => launched!.app;
  const page = () => launched!.window;
  const setTitle = (conversationId: string, title: string) => page().evaluate(async (args) => {
    const r = await fetch('/api/v1/conversation/title', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer host-identity' }, body: JSON.stringify(args) });
    return r.status;
  }, { conversationId, title });
  const syncNow = async () => {
    await page().goto(ACCOUNT);
    const button = page().getByTestId('mac-account-sync-now');
    await expect(button).toBeEnabled({ timeout: 15_000 });
    await button.click();
    await expect.poll(async () => (await syncStatus(app())).phase, { timeout: 20_000 }).not.toBe('syncing');
  };

  test.beforeAll(async () => {
    guard = vendorGuard();
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-sync-'));
    // This Mac's own data, from before any sign-in: one conversation with its two messages.
    fs.mkdirSync(path.join(profile, 'agent-data'), { recursive: true });
    const store = new BuildStore(path.join(profile, 'agent-data', 'index.sqlite'));
    try {
      const conversation = store.createConversation('local', { title: 'Mac notes' });
      localConversationId = conversation.id;
      const first = store.appendMessage('local', { conversationId: conversation.id, role: 'user', content: 'Hello from the Mac' });
      store.appendMessage('local', { conversationId: conversation.id, role: 'assistant', content: 'Hello back', previousMessageId: first.id, aiVendor: 'codex' });
      for (const prompt of ['First untitled', 'Second untitled', 'Third untitled']) {
        const made = store.createConversation('local', {});
        store.appendMessage('local', { conversationId: made.id, role: 'user', content: prompt });
        untitled.push(made.id);
      }
    } finally {
      store.close();
    }
    sync = await new FakeSyncServer().start();
    server = await new FakeServer().start();
    mountApi(server, sync);
    launched = await launchApp({ userDataDir: profile, env: { GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: server.url, GENFLOWLY_TEST_UPDATE_DELAY_MS: '600000', ...fakeCliEnv('codex', 'happy-path') } });
    await pageReady(launched.window);
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
  });

  test.afterAll(async () => {
    await closeApp(launched?.app);
    launched = undefined;
    await server.stop();
    sync.stop();
    fs.rmSync(profile, { recursive: true, force: true });
    expect(guard.changed()).toEqual([]);
  });

  test('1. signing in offers to attach this Mac’s data, with its counts', async () => {
    expect(await identityOf(app())).toMatchObject({ mode: 'local' });
    expect(await windowPresence(app())).toEqual({ hidden: true, visible: false });
    await testSignIn(app(), TOKEN, USER);
    await expect.poll(async () => (await identityOf(app())).mode).toBe('signedIn');
    const dialog = page().getByTestId('attach-local-data-dialog');
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await expect(dialog).toContainText('4');
    expect((await syncStatus(app())).offer).toMatchObject({ account: { id: USER.id }, conversations: 4, agents: 0, jobs: 0 });
    await screenshot(app(), path.join(screenshotsDir(test.info()), '32-sync-attach-offer.png'));
    // Nothing of this Mac's went to the server before the answer.
    expect(sync.conversations.size).toBe(0);
  });

  test('2. Attach moves the rows to the account and a push lands them on the server', async () => {
    await page().getByTestId('attach-local-data-attach').click();
    await expect(page().getByTestId('attach-local-data-dialog')).toBeHidden({ timeout: 15_000 });
    expect(await rows(app(), 'select distinct account_id from build_conversations')).toEqual([{ account_id: USER.id }]);
    await expect.poll(() => sync.conversations.size, { timeout: 20_000 }).toBe(4);
    const pushed = sync.conversations.get(localConversationId)!;
    expect(pushed).toMatchObject({ id: localConversationId, title: 'Mac notes' });
    expect([...sync.messages.values()].filter((m) => m.conversationId === localConversationId).map((m) => m.text ?? m.content)).toEqual(['Hello from the Mac', 'Hello back']);
    expect(server.requestsTo('/api/v1/sync/build').every((r) => r.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
    await expect.poll(async () => (await syncStatus(app())).pendingCount, { timeout: 20_000 }).toBe(0);
    await page().goto(ACCOUNT);
    await expect(page().getByTestId('mac-account-signed-in')).toBeVisible({ timeout: 15_000 });
    await expect(page().getByTestId('mac-account-pending')).toHaveText('0');
    await expect(page().getByTestId('mac-account-last-sync')).not.toHaveText(/never/i);
    await screenshot(app(), path.join(screenshotsDir(test.info()), '32-sync-account-page.png'));
  });

  test('3. a pull brings a conversation made elsewhere into the list', async () => {
    serverConversationId = crypto.randomUUID();
    const at = new Date().toISOString();
    sync.putConversation({ id: serverConversationId, title: 'From the server', createdAt: at, updatedAt: at });
    sync.putMessage({ id: crypto.randomUUID(), conversationId: serverConversationId, role: 'user', text: 'Written on the website', createdAt: at });
    await syncNow();
    expect(await rows(app(), 'select title, origin, account_id from build_conversations where id = ?', serverConversationId)).toEqual([{ title: 'From the server', origin: 'server', account_id: USER.id }]);
    await page().goto(`${APP_SCHEME_ORIGIN}/build`);
    await expect(page().getByRole('button', { name: /From the server/ }).first()).toBeVisible({ timeout: 15_000 });
    await page().getByRole('button', { name: /From the server/ }).first().click();
    await expect(page().getByTestId('center-section-content').getByText('Written on the website')).toBeVisible({ timeout: 15_000 });
    await screenshot(app(), path.join(screenshotsDir(test.info()), '32-sync-pulled-conversation.png'));
  });

  test('4. a title changed on both sides: the later write wins, whichever side made it', async () => {
    // The server's change is the later one: it replaces the Mac's.
    const [first, second] = untitled;
    expect(await setTitle(first, 'Mac title')).toBe(200);
    expect(await rows(app(), 'select title from build_conversations where id = ?', first)).toEqual([{ title: 'Mac title' }]);
    sync.putConversation({ id: first, title: 'Server title', updatedAt: new Date(Date.now() + 1_500).toISOString() });
    await syncNow();
    expect(await rows(app(), 'select title from build_conversations where id = ?', first)).toEqual([{ title: 'Server title' }]);
    expect(sync.conversations.get(first)!.title).toBe('Server title');
    // The Mac's change is the later one: the server takes it.
    sync.putConversation({ id: second, title: 'Server title first', updatedAt: new Date(Date.now() - 60_000).toISOString() });
    expect(await setTitle(second, 'Mac title wins')).toBe(200);
    await syncNow();
    expect(sync.conversations.get(second)!.title).toBe('Mac title wins');
    expect(await rows(app(), 'select title from build_conversations where id = ?', second)).toEqual([{ title: 'Mac title wins' }]);
    await page().goto(`${APP_SCHEME_ORIGIN}/build`);
    await expect(page().getByRole('button', { name: /Server title/ }).first()).toBeVisible({ timeout: 15_000 });
    await expect(page().getByRole('button', { name: /Mac title wins/ }).first()).toBeVisible();
  });

  test('5. with the server away a change waits as pending; back, it syncs', async () => {
    const port = server.port;
    await server.stop();
    const [, , third] = untitled;
    expect(await setTitle(third, 'Written offline')).toBe(200);
    await syncNow();
    await expect.poll(async () => (await syncStatus(app())).online, { timeout: 20_000 }).toBe(false);
    expect((await syncStatus(app())).pendingCount).toBeGreaterThan(0);
    await page().goto(ACCOUNT);
    await expect(page().getByTestId('mac-account-offline')).toBeVisible({ timeout: 15_000 });
    await expect(page().getByTestId('mac-account-pending')).not.toHaveText('0');
    await screenshot(app(), path.join(screenshotsDir(test.info()), '32-sync-offline.png'));
    expect(sync.conversations.get(third)!.title ?? null).toBeNull();

    await server.start(port);
    await syncNow();
    await expect.poll(async () => (await syncStatus(app())).pendingCount, { timeout: 20_000 }).toBe(0);
    expect(sync.conversations.get(third)!.title).toBe('Written offline');
    await expect(page().getByTestId('mac-account-signed-in')).toBeVisible({ timeout: 15_000 });
    await expect(page().getByTestId('mac-account-pending')).toHaveText('0');
    expect(await windowPresence(app())).toEqual({ hidden: true, visible: false });
  });
});
