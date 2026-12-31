import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { FakeServer, type RecordedRequest } from '../fake-server/fakeServer';
import { FakeSyncServer } from '../sync/fakeSyncServer';
import { closeApp, launchApp, LaunchedApp, LIVE, screenshot, screenshotOnFailure, screenshotsDir } from './app';
import { mountApi } from './syncApi';
import { engineRows, facadeJson, hasWebBuild, identityOf, pageCalls, pageReady, pastFirstRun, suiteEngineEnv, testSignIn, WEB_BUILD, WEB_BUILD_HELP, WITH_ENGINE } from './webBuild';

/*
 * What becomes of the page's calls while the sidecar starts, stops or somebody else signs in, on the
 * real Mac web build with the real sidecar and two accounts (CI mode; UA-846, UA-847, UA-823). The
 * sidecar is stopped and killed by its pid, as a crash or a busy Mac would. Hidden throughout.
 */

const ANA = { id: '44444444-4444-4444-8444-444444444444', name: 'Ana Ruiz', email: 'ana@example.com' };
const BEN = { id: '55555555-5555-4555-8555-555555555555', name: 'Ben Okoro', email: 'ben@example.com' };
const TOKENS = { [ANA.id]: 'token-ana', [BEN.id]: 'token-ben' };
const SWITCHED = "You switched accounts, so this wasn't done.";
const STOPPED = 'The engine stopped before it answered. This may have been done, so check before you try again.';

interface EngineProbe {
  __unbiaseRunner: { engine(): { state: { kind: string }; pid: number | null } };
}
const engineOf = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as EngineProbe).__unbiaseRunner.engine());
const engineReady = (app: ElectronApplication) => expect.poll(async () => (await engineOf(app)).state.kind, { timeout: 120_000 }).toBe('ready');

/** A chat of This Mac's with one question, as the sidecar keeps it; the app isn't running. */
function seedChat(profile: string, id: string, title: string, question: string): void {
  const db = new DatabaseSync(path.join(profile, 'engine-data', 'engine.sqlite'), { timeout: 30_000 } as never);
  const at = new Date().toISOString();
  try {
    const messageId = crypto.randomUUID();
    for (const [table, key, body] of [
      ['Conversation', id, { conversationId: id, title, client: 'REACT_APP' }],
      ['Message', messageId, { messageId, conversationId: id, role: 'user', text: question, sequence: 0, previousMessageId: '' }],
    ] as const) db.prepare("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', ?, ?, ?)").run(table, key, JSON.stringify({ ...body, customerId: 'local', createdAt: at, updatedAt: at }));
  } finally {
    db.close();
  }
}

test.describe("The page's calls over an account switch and a sidecar that goes away (UA-846, UA-847, UA-823), CI mode", () => {
  test.skip(LIVE || !WITH_ENGINE, 'CI mode with E2E_ENGINE=1 only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let launched: LaunchedApp | undefined;
  let profile: string | undefined;
  let server: FakeServer;
  let accounts: Map<string, { user: typeof ANA; sync: FakeSyncServer }>;

  test.beforeEach(async () => {
    server = new FakeServer();
    accounts = new Map([ANA, BEN].map((user) => [TOKENS[user.id], { user, sync: new FakeSyncServer() }]));
    mountApi(server, new FakeSyncServer(), ANA);
    const whose = (request: RecordedRequest) => accounts.get((request.headers.authorization ?? '').replace('Bearer ', ''));
    const synced = (request: RecordedRequest) => {
      const said = whose(request)?.sync.respond({ method: request.method, query: new URLSearchParams(request.query), headers: request.headers, body: request.body });
      return said ? { status: said.status, json: said.body } : { status: 401, json: { code: 'UNAUTHORIZED' } };
    };
    server.route('GET /api/v1/sync/build', synced);
    server.route('POST /api/v1/sync/build', synced);
    server.route('POST /api/v1/onboard', (request) => {
      const user = whose(request)?.user;
      return user ? { json: { customerId: user.id, customerName: user.name, onboardingCompleted: true, aiConfigPreferences: {}, aiVendorAPIKeyStatusList: [], vectorDBConfigStatusList: [] } } : { status: 401, json: { code: 'UNAUTHORIZED' } };
    });
    server.route('GET /api/v1/profile', (request) => {
      const user = whose(request)?.user;
      return user ? { json: { customerId: user.id, name: user.name, email: user.email, isDiscoverable: false } } : { status: 401, json: { code: 'UNAUTHORIZED' } };
    });
    await server.start();
  });
  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
    await server.stop();
    if (profile) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
    profile = undefined;
  });

  async function launch(userDataDir?: string): Promise<LaunchedApp> {
    launched = await launchApp({ ...(userDataDir && { userDataDir }), env: { ...suiteEngineEnv(), GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: server.url, GENFLOWLY_TEST_GATEWAY_HTTP: '1' } });
    return launched;
  }
  async function signedIn(app: ElectronApplication, window: Page, user: typeof ANA): Promise<void> {
    await testSignIn(app, TOKENS[user.id], user);
    await expect.poll(async () => { const now = await identityOf(app); return now.mode === 'signedIn' && now.user.id; }, { timeout: 30_000 }).toBe(user.id);
    await expect(window.getByTestId('projects-widget')).toBeVisible({ timeout: 60_000 });
  }
  /** A project made as a person makes one; returns once its call is on its way. */
  async function askForProject(window: Page, name: string): Promise<void> {
    await window.getByTestId('conv-history-new-project').click();
    await window.getByTestId('new-project-name-input').fill(name);
    await window.getByTestId('new-project-create-btn').click();
  }
  const projects = (profile: string) => engineRows(profile, "select account_id, body from items where tbl = 'CustomerProjects'")
    .map((row) => [String(row.account_id), (JSON.parse(String(row.body)) as { name?: string }).name]);
  const madeCalls = async (app: ElectronApplication) => (await pageCalls(app)).filter((call) => call.method === 'POST' && call.target === '/v1/project').map((call) => [call.status, call.code]);
  const shot = (app: ElectronApplication, name: string) => screenshot(app, path.join(screenshotsDir(test.info()), `${name}.png`));

  test("a project asked for while the sidecar restarted is nobody's once somebody else signed in, and the person hears it", async () => {
    test.setTimeout(300_000);
    const { app, window, userDataDir } = await launch();
    await pageReady(window);
    await pastFirstRun(app, window);
    await signedIn(app, window, ANA);
    await askForProject(window, 'Of Ana, kept');
    await expect.poll(() => projects(userDataDir), { timeout: 30_000 }).toEqual([[ANA.id, 'Of Ana, kept']]);
    await expect(window.getByTestId('projects-widget')).toContainText('Of Ana, kept');

    process.kill((await engineOf(app)).pid!, 'SIGKILL');
    await expect.poll(async () => (await engineOf(app)).state.kind).toBe('degraded');
    await askForProject(window, 'Of Ana, on its way');
    await signedIn(app, window, BEN);
    await expect(window.getByText(SWITCHED)).toBeVisible({ timeout: 60_000 });
    await window.waitForTimeout(500);
    await shot(app, '60-account-calls-switched');
    await engineReady(app);
    await expect(window.getByTestId('projects-widget')).not.toContainText('Of Ana');
    // Refused at the try the switch fell on: the first, or the page's second once the first said "starting".
    const made = await madeCalls(app);
    expect([made[0], made.at(-1)]).toEqual([[200, null], [409, 'ACCOUNT_CHANGED']]);
    expect(made.slice(1, -1).filter(([, code]) => code !== 'ENGINE_STARTING')).toEqual([]);
    expect(projects(userDataDir)).toEqual([[ANA.id, 'Of Ana, kept']]);

    // Ben's own calls go through, and Ana finds theirs again.
    await askForProject(window, 'Of Ben');
    await expect.poll(() => projects(userDataDir), { timeout: 30_000 }).toContainEqual([BEN.id, 'Of Ben']);
    await signedIn(app, window, ANA);
    await expect(window.getByTestId('projects-widget')).toContainText('Of Ana, kept', { timeout: 30_000 });
    await expect(window.getByTestId('projects-widget')).not.toContainText('Of Ben');
    expect((await pageCalls(app)).filter((call) => call.code === 'INVALID_AUTHORIZATION')).toEqual([]);
  });

  test('a project the sidecar took and never answered is asked for once, and the person reads that it may have been made', async () => {
    test.setTimeout(300_000);
    const { app, window, userDataDir } = await launch();
    await pageReady(window);
    await pastFirstRun(app, window);
    await signedIn(app, window, ANA);
    const { pid } = await engineOf(app);
    process.kill(pid!, 'SIGSTOP');
    try {
      await askForProject(window, 'Maybe made');
      await window.waitForTimeout(2_000);
      expect(await madeCalls(app)).toEqual([]);
    } finally {
      process.kill(pid!, 'SIGKILL');
    }
    const said = window.getByText(STOPPED);
    await expect(said).toBeVisible({ timeout: 30_000 });
    // Over the dialog, which is still open for the person to press again.
    await expect(window.getByTestId('new-project-create-btn')).toBeVisible();
    await expect.poll(() => said.evaluate((node) => {
      const box = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    })).toBe(true);
    // The toast has slid in.
    await window.waitForTimeout(500);
    await shot(app, '61-account-calls-engine-stopped');
    await engineReady(app);
    // Long enough for a repeat, had there been one.
    await window.waitForTimeout(5_000);
    expect(await madeCalls(app)).toEqual([[502, 'ENGINE_STOPPED']]);
    // It lay in the socket of a sidecar that stood still, so it was not made: the list, asked again, says so.
    expect(projects(userDataDir)).toEqual([]);
    await expect(window.getByTestId('projects-widget')).not.toContainText('Maybe made');
  });

  test('opened again while the sidecar takes long to start, the projects, the chats and the chat of the address come once it is ready', async () => {
    test.setTimeout(400_000);
    // The test's own, to open again.
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-e2e-'));
    const first = await launch(profile);
    await pageReady(first.window);
    await pastFirstRun(first.app, first.window);
    const made = await facadeJson<{ projectId: string }>(first.app, 'POST', '/api/v1/project', { name: 'Kept project', space: 'chat' });
    expect(made.status).toBe(200);
    const chat = crypto.randomUUID();
    await expect(first.window.getByTestId('chats-widget')).toBeVisible({ timeout: 60_000 });
    await closeApp(first.app);
    launched = undefined;
    seedChat(profile, chat, 'Kept chat', 'How long do quinces cook?');

    const { app, window } = await launch(profile);
    await expect.poll(async () => (await engineOf(app)).pid, { timeout: 30_000 }).not.toBeNull();
    const { pid } = await engineOf(app);
    process.kill(pid!, 'SIGSTOP');
    try {
      await window.goto(`${APP_SCHEME_ORIGIN}/chat/${chat}`);
      await pageReady(window);
      // Each read is waited for by the app, asked once more by the page, then refused.
      await expect.poll(async () => (await pageCalls(app)).filter((call) => call.code === 'ENGINE_STARTING' && call.target.startsWith('/v1/projects')).length, { timeout: 90_000 }).toBeGreaterThan(1);
      await expect(window.getByText('Kept project')).toHaveCount(0);
    } finally {
      process.kill(pid!, 'SIGCONT');
    }
    await engineReady(app);
    await expect(window.getByTestId('projects-widget')).toContainText('Kept project', { timeout: 30_000 });
    await expect(window.getByTestId('chats-widget')).toContainText('Kept chat', { timeout: 30_000 });
    await expect(window.getByTestId('center-section-content').getByText('How long do quinces cook?')).toBeVisible({ timeout: 30_000 });
    await shot(app, '62-account-calls-opened-again');
  });
});
