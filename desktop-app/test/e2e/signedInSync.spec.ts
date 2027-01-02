import { expect, test } from '@playwright/test';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { SECRETS_FILE } from '../../src/runner/secrets';
import { BuildStore } from '../../src/store/buildStore';
import { FakeServer } from '../fake-server/fakeServer';
import { plant, scan } from '../helpers/secretScan';
import { vendorGuard, VendorGuard } from '../security/vendorGuard';
import { FakeSyncServer } from '../sync/fakeSyncServer';
import { clickMenuItem, closeApp, goOn, launchApp, LaunchedApp, LIVE, refuse, screenshot, screenshotOnFailure, screenshotsDir, windowPresence, windowTitled } from './app';
import { ACCOUNT_PAGE, mountApi, syncNow as syncNowOn } from './syncApi';
import { clickTray } from './updates';
import { fakeCliEnv, hasWebBuild, identityOf, pageReady, pageToken, rows, splashGone, syncStatus, testSignIn, WEB_BUILD, WEB_BUILD_HELP, WITH_ENGINE } from './webBuild';

/*
 * The signed-in sync (UA-466), CI mode: the Mac web build against the fake server, whose sync
 * route is the fake sync server's. The app signs in through the identity service's test hook,
 * attaches this Mac's data, pushes, pulls, resolves a title changed on both sides by the later
 * write, and catches up after the server was away. Its connectors sync too (UA-573): a remote one
 * and a Mac-run server made as This Mac go up with Sync, the key sealed and never in a push, the
 * website then showing them synced and on this Mac; a connector removed there goes from this Mac
 * with its key. Sign Out in the menus asks before the account's keys go (UA-663). Hidden throughout.
 */

const USER = { id: '11111111-1111-4111-8111-111111111111', name: 'Neel K', email: 'n@example.com' };
const TOKEN = 'e2e-sync-token-1';
const CONNECTORS = `${APP_SCHEME_ORIGIN}/settings/connectors/connectors`;
/** A remote connector's address: never called here, only kept and synced. */
const REMOTE_URL = 'https://mcp.e2e-remote.example/mcp';

test.describe('Signed-in sync (UA-466), CI mode', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(LIVE, 'CI mode only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);
  // Sync carries the Build store; with the sidecar the page's rows are its own, and the sidecar's rows don't sync yet.
  test.skip(WITH_ENGINE, "the sidecar's rows don't sync with the account yet: the sync engine reads the Build store");

  let guard: VendorGuard;
  let profile: string;
  let server: FakeServer;
  let sync: FakeSyncServer;
  let launched: LaunchedApp | undefined;
  let localConversationId = '';
  let serverConversationId = '';
  let localServerId = '';
  const decoys = plant('connector key');
  /** Conversations seeded without a title: the title route names an untitled one once, so each conflict gets its own. */
  const untitled: string[] = [];

  const app = () => launched!.app;
  const page = () => launched!.window;
  const setTitle = async (conversationId: string, title: string) => page().evaluate(async ([args, auth]) => {
    const r = await fetch('/api/v1/conversation/title', { method: 'POST', headers: { 'content-type': 'application/json', Authorization: auth }, body: JSON.stringify(args) });
    return r.status;
  }, [{ conversationId, title }, await pageToken(page())] as const);
  const api = async (method: string, apiPath: string, body?: unknown) => page().evaluate(async ([m, p, b, auth]) => {
    const r = await fetch(`/api${p}`, { method: m, headers: { 'content-type': 'application/json', Authorization: auth }, ...(b !== undefined && { body: JSON.stringify(b) }) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  }, [method, apiPath, body, await pageToken(page())] as const);
  const device = () => page().evaluate(() => (window as unknown as { unbiaseCode: { device(): Promise<{ id: string; name: string }> } }).unbiaseCode.device());
  const vaultNames = () => Object.keys((JSON.parse(fs.readFileSync(path.join(profile, SECRETS_FILE), 'utf8')) as { namespaces: Record<string, Record<string, unknown>> }).namespaces['connector-key'] ?? {});
  const syncNow = () => syncNowOn(app(), page());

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
      // A remote connector of This Mac's, as the engine keeps it in the Build store: adding one is the engine's (UA-962), which this suite doesn't run.
      store.putConnector('local', {
        id: 'e2e_remote', kind: 'mcp', label: 'E2E remote', ref: REMOTE_URL, credentialRef: 'E2E_REMOTE',
        headers: { Authorization: 'Bearer {{credential.token}}' }, tools: [{ name: 'echo', description: 'Echoes.' }],
      });
    } finally {
      store.close();
    }
    sync = await new FakeSyncServer().start();
    server = await new FakeServer().start();
    mountApi(server, sync, USER);
    launched = await launchApp({ userDataDir: profile, env: { GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: server.url, GENFLOWLY_TEST_UPDATE_DELAY_MS: '600000', ...fakeCliEnv('codex', 'happy-path') } });
    await pageReady(launched.window);
    // As This Mac: a remote connector with its key in the vault, and a server that runs on this Mac.
    expect((await api('POST', '/v1/tool-credentials', { toolType: 'E2E_REMOTE', authType: 'api_key', credentials: { token: decoys.token }, addresses: [REMOTE_URL] })).status).toBe(200);
    expect(vaultNames()).toEqual(['local/E2E_REMOTE']);
    expect(((await api('GET', '/v1/connectors')).body as { connectors: { id: string; cloud: boolean }[] }).connectors).toContainEqual(expect.objectContaining({ id: 'e2e_remote', cloud: false }));
    const made = await api('POST', '/v1/local-mcp-servers', { name: 'E2E local', command: process.execPath, args: [path.join(__dirname, '../fake-mcp/server.js')], secretNames: [] });
    expect(made.status).toBe(201);
    localServerId = (made.body as { id: string }).id;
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
    await expect(dialog).toContainText('2 connectors');
    expect((await syncStatus(app())).offer).toMatchObject({ account: { id: USER.id }, conversations: 4, agents: 0, jobs: 0, connectors: 2 });
    await screenshot(app(), path.join(screenshotsDir(test.info()), '32-sync-attach-offer.png'));
    // Nothing of this Mac's went to the server before the answer.
    expect(sync.conversations.size).toBe(0);
    expect(sync.tools.size + sync.localServers.size + sync.toolCredentials.size).toBe(0);
    // Not now, and later Sync on the Account page: the same question, which names the key.
    await page().getByTestId('attach-local-data-keep').click();
    await expect(dialog).toBeHidden();
    await page().goto(ACCOUNT_PAGE);
    await page().getByTestId('mac-account-attach').click();
    await expect(page().getByTestId('attach-local-data-keys')).toHaveText('The key for E2E remote goes up with it.', { timeout: 15_000 });
    expect([sync.conversations.size, vaultNames()]).toEqual([0, ['local/E2E_REMOTE']]);
  });

  test('2. Attach moves the rows to the account and a push lands them on the server', async () => {
    await page().getByTestId('attach-local-data-attach').click();
    await expect(page().getByTestId('attach-local-data-dialog')).toBeHidden({ timeout: 15_000 });
    expect(await rows(app(), 'select distinct account_id from build_conversations')).toEqual([{ account_id: USER.id }]);
    expect(vaultNames()).toEqual([`${USER.id}/E2E_REMOTE`]);
    await expect.poll(() => sync.conversations.size, { timeout: 20_000 }).toBe(4);
    const pushed = sync.conversations.get(localConversationId)!;
    expect(pushed).toMatchObject({ id: localConversationId, title: 'Mac notes' });
    expect([...sync.messages.values()].filter((m) => m.conversationId === localConversationId).map((m) => m.text ?? m.content)).toEqual(['Hello from the Mac', 'Hello back']);
    expect(server.requestsTo('/api/v1/sync/build').every((r) => r.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
    await expect.poll(async () => (await syncStatus(app())).pendingCount, { timeout: 20_000 }).toBe(0);
    await page().goto(ACCOUNT_PAGE);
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
    await page().goto(ACCOUNT_PAGE);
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

  test('6. the connector and the Mac-run server went up with Sync, the key sealed and never in a push; the website shows them synced and on this Mac', async () => {
    const mac = await device();
    expect(sync.tools.get('e2e_remote')).toMatchObject({ provider: 'mcp', url: REMOTE_URL, label: 'E2E remote', credentialRef: 'E2E_REMOTE', headers: { Authorization: 'Bearer {{credential.token}}' } });
    expect(sync.localServers.get(localServerId)).toMatchObject({ name: 'E2E local', devices: { [mac.id]: { name: mac.name } } });
    await expect.poll(() => sync.openKey(USER.id, 'E2E_REMOTE'), { timeout: 20_000 }).toEqual({ token: decoys.token });
    expect(sync.plainKeys).toEqual([]);
    // The account's now, and allowed to go where it was typed for: This Mac has none any more.
    expect(vaultNames()).toEqual([`${USER.id}/E2E_REMOTE`]);
    expect(await rows(app(), 'select id, in_cloud, pending_sync from build_connectors where account_id = ?', USER.id)).toEqual([{ id: 'e2e_remote', in_cloud: 1, pending_sync: 0 }]);
    const listed = (await api('GET', '/v1/connectors')).body as { connectors: { id: string; cloud: boolean; macs: { id: string; name: string }[] }[] };
    expect(listed.connectors.map((c) => [c.id, c.cloud, c.macs])).toEqual([[localServerId, false, [mac]], ['e2e_remote', true, []]]);

    await page().goto(CONNECTORS);
    await expect(page().getByText('Synced with cloud').first()).toBeVisible({ timeout: 15_000 });
    await expect(page().getByText(mac.name, { exact: true }).first()).toBeVisible();
    await splashGone(page());
    await screenshot(app(), path.join(screenshotsDir(test.info()), '32-sync-connectors.png'));

    const pushes = Object.fromEntries(sync.pushes.map((push, i) => [`sync push ${i + 1}`, JSON.stringify(push)]));
    const logs = fs.readFileSync(path.join(profile, 'logs', 'runner.log'), 'utf8');
    expect(scan(decoys, { files: [path.join(profile, 'agent-data', 'index.sqlite'), path.join(profile, SECRETS_FILE)], captures: { ...pushes, logs, stored: JSON.stringify([...sync.toolCredentials.values()]) } })).toEqual([]);
  });

  test('7. a connector removed on the website goes from this Mac with its key, and one added there comes down', async () => {
    sync.removeConnector('e2e_remote');
    sync.putMcpConnector({ name: 'website_tool', url: 'https://website.example/mcp', label: 'Website tool', tools: [{ name: 'w' }] });
    await syncNow();
    expect(await rows(app(), 'select id from build_connectors where account_id = ? and deleted_at is null', USER.id)).toEqual([{ id: 'website_tool' }]);
    expect(vaultNames()).toEqual([]);
    expect(sync.toolCredentials.has('E2E_REMOTE')).toBe(false);
    await page().goto(CONNECTORS);
    await expect(page().getByText('Website tool').first()).toBeVisible({ timeout: 15_000 });
    expect(await windowPresence(app())).toEqual({ hidden: true, visible: false });
  });

  test("8. the menus' Sign Out says which keys are only on this Mac: Cancel keeps them and the account, a yes deletes them", async () => {
    expect((await api('POST', '/v1/tool-credentials', { toolType: 'ONLY_HERE', authType: 'api_key', credentials: { token: decoys.token }, addresses: [REMOTE_URL] })).status).toBe(200);
    const question = `Sign out of ${USER.name}?`;
    await clickTray(app(), 'sign-out');
    const asked = await windowTitled(app(), question);
    await expect(asked.getByTestId('confirm-message')).toHaveText("The account's data stays on this Mac, but the key this Mac keeps for the account is deleted from it. It is only on this Mac, so you have to type it again.");
    await expect(asked.getByTestId('confirm-details')).toHaveText('ONLY_HERE');
    await asked.screenshot({ path: path.join(screenshotsDir(test.info()), 'mac-e2e-sign-out-question.png') });
    await refuse(asked, 'Cancel');
    await expect.poll(() => asked.isClosed()).toBe(true);
    expect((await identityOf(app())).mode).toBe('signedIn');
    expect(vaultNames()).toEqual([`${USER.id}/ONLY_HERE`]);

    await clickMenuItem(app(), 'sign-out');
    await goOn(await windowTitled(app(), question), 'Sign Out');
    await expect.poll(async () => (await identityOf(app())).mode).toBe('local');
    expect(vaultNames()).toEqual([]);
    expect(await windowPresence(app())).toEqual({ hidden: true, visible: false });
  });
});
