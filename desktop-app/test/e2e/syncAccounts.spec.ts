import crypto from 'crypto';
import fs from 'fs';
import type http from 'http';
import os from 'os';
import path from 'path';
import { expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { FakeServer } from '../fake-server/fakeServer';
import { FakeSyncServer } from '../sync/fakeSyncServer';
import { closeApp, filesContaining, launchApp, LaunchedApp, LIVE, screenshotOnFailure, windowTitled } from './app';
import { ACCOUNT_PAGE, mountApi } from './syncApi';
import { engineRows, hasWebBuild, identityOf, pageReady, pastFirstRun, suiteEngineEnv, syncStatus, testSignIn, WEB_BUILD, WEB_BUILD_HELP, WITH_ENGINE } from './webBuild';

/*
 * One Mac, two accounts, with the sidecar in its sandbox and a cloud that tells them apart by their
 * tokens (CI mode): what is on its way for one never reaches the other (UA-840), and an account whose
 * data was removed leaves nothing readable behind (UA-841). Hidden throughout.
 */

const ANA = { id: '44444444-4444-4444-8444-444444444444', name: 'Ana Ruiz', email: 'ana@example.com' };
const BEN = { id: '55555555-5555-4555-8555-555555555555', name: 'Ben Okoro', email: 'ben@example.com' };
const TOKENS = { [ANA.id]: 'token-ana', [BEN.id]: 'token-ben' };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

/** Our sync route for several accounts: the bearer says whose. */
class Cloud {
  readonly server = new FakeServer();
  readonly accounts = new Map([ANA, BEN].map((user) => [TOKENS[user.id], new FakeSyncServer()]));
  /** Waited for before a call is answered. */
  before: (token: string, method: string) => Promise<void> = async () => undefined;

  async start(): Promise<this> {
    mountApi(this.server, new FakeSyncServer(), ANA);
    const answer = async (request: { method: string; query: Record<string, string>; headers: http.IncomingHttpHeaders; body: string }) => {
      const token = (request.headers.authorization ?? '').replace('Bearer ', '');
      await this.before(token, request.method);
      const sync = this.accounts.get(token);
      if (!sync) return { status: 401, json: { code: 'UNAUTHORIZED' } };
      const said = sync.respond({ method: request.method, query: new URLSearchParams(request.query), headers: request.headers, body: request.body })!;
      return { status: said.status, json: said.body };
    };
    this.server.route('GET /api/v1/sync/build', answer);
    this.server.route('POST /api/v1/sync/build', answer);
    await this.server.start();
    return this;
  }

  of(user: typeof ANA): FakeSyncServer {
    return this.accounts.get(TOKENS[user.id])!;
  }
}

test.describe('Two accounts on one Mac (UA-840, UA-841), CI mode', () => {
  test.skip(LIVE || !WITH_ENGINE, 'CI mode with E2E_ENGINE=1 only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let launched: LaunchedApp | undefined;
  let cloud: Cloud;
  let profile: string | undefined;
  test.beforeEach(async () => { cloud = await new Cloud().start(); });
  test.afterEach(async ({}, testInfo) => {
    cloud.before = async () => undefined;
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
    await cloud.server.stop();
    if (profile) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
    profile = undefined;
  });

  async function launch(userDataDir?: string) {
    launched = await launchApp({ ...(userDataDir && { userDataDir }), env: { ...suiteEngineEnv(), GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: cloud.server.url } });
    await pageReady(launched.window);
    await pastFirstRun(launched.app, launched.window);
    return launched;
  }
  const titles = (profile: string, user: typeof ANA) => engineRows(profile, "select body from items where account_id = ? and tbl = 'Conversation'", user.id)
    .map((row) => String((JSON.parse(String(row.body)) as { title?: string }).title));
  const settled = (app: ElectronApplication, user: typeof ANA) => expect.poll(async () => {
    const status = await syncStatus(app);
    return [status.account, status.phase, status.pendingCount];
  }, { timeout: 90_000 }).toEqual([user.id, 'idle', 0]);

  test("signed out and in as somebody else while a page of the first account's chats is on its way: neither gets a chat of the other's", async () => {
    test.setTimeout(300_000);
    for (const [user, name] of [[ANA, 'Ana'], [BEN, 'Ben']] as const) {
      for (let i = 0; i < 300; i++) cloud.of(user).putConversation({ id: crypto.randomUUID(), title: `${name} ${i}`, createdAt: at(i), updatedAt: at(i) });
    }
    const { app, userDataDir } = await launch();
    let release = () => undefined as void;
    let held = false;
    cloud.before = async (token, method) => {
      if (held || token !== TOKENS[ANA.id] || method !== 'GET') return;
      held = true;
      await new Promise<void>((resolve) => { release = resolve; });
    };
    await testSignIn(app, TOKENS[ANA.id], ANA);
    await expect.poll(() => held, { timeout: 60_000 }).toBe(true);
    await testSignIn(app, TOKENS[BEN.id], BEN);
    await expect.poll(async () => { const identity = await identityOf(app); return identity.mode === 'signedIn' && identity.user.id; }, { timeout: 30_000 }).toBe(BEN.id);
    release();
    await expect.poll(() => titles(userDataDir, BEN).length, { timeout: 60_000 }).toBe(300);
    await settled(app, BEN);
    const others = (user: typeof ANA, name: string) => titles(userDataDir, user).filter((title) => !title.startsWith(name));
    expect([others(BEN, 'Ben'), others(ANA, 'Ana')]).toEqual([[], []]);

    // Back as Ana: the rest of theirs comes, and nothing of Ben's went up to them meanwhile.
    await testSignIn(app, TOKENS[ANA.id], ANA);
    await expect.poll(() => titles(userDataDir, ANA).length, { timeout: 60_000 }).toBe(300);
    await settled(app, ANA);
    expect(others(ANA, 'Ana')).toEqual([]);
    for (const [user, name] of [[ANA, 'Ana'], [BEN, 'Ben']] as const) {
      expect([...cloud.of(user).conversations.values()].filter((row) => !String(row.title).startsWith(name))).toEqual([]);
    }
  });

  test("a removed account's chats can't be read in any file of the profile, and the other account's stay", async () => {
    test.setTimeout(300_000);
    // The test's own, to look into once the app has quit.
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-e2e-'));
    const theirs = 'quittenmus';
    const others = 'zwetschgenroester';
    const chat = crypto.randomUUID();
    for (const [user, word] of [[ANA, theirs], [BEN, others]] as const) {
      for (let i = 0; i < 30; i++) {
        const id = i === 0 && user === ANA ? chat : crypto.randomUUID();
        cloud.of(user).putConversation({ id, title: `Recipe ${i}`, createdAt: at(i), updatedAt: at(i) });
        cloud.of(user).putMessage({ id: crypto.randomUUID(), conversationId: id, role: 'user', text: `How long does ${word} cook, for ${i} people?`, createdAt: at(i) });
      }
    }
    const { app, window, userDataDir } = await launch(profile);
    for (const user of [BEN, ANA]) {
      await testSignIn(app, TOKENS[user.id], user);
      await expect.poll(() => titles(userDataDir, user).length, { timeout: 60_000 }).toBe(30);
      await settled(app, user);
    }
    // Seen in the page, too.
    await window.goto(`${APP_SCHEME_ORIGIN}/chat/${chat}`);
    await expect(window.getByText(`How long does ${theirs} cook`, { exact: false }).first()).toBeVisible({ timeout: 30_000 });
    expect(filesContaining(userDataDir, theirs)).not.toEqual([]);
    // That it was seen goes up as well: then nothing exists only here.
    await expect.poll(() => engineRows(userDataDir, 'select pk from sync_marks where account_id = ?', ANA.id), { timeout: 90_000 }).toEqual([]);

    await window.goto(ACCOUNT_PAGE);
    await pageReady(window);
    await window.getByTestId(`mac-account-remove-${ANA.id}`).click();
    await window.getByTestId('mac-account-remove-confirm').click();
    const asked = await windowTitled(app, "Remove Ana Ruiz's data from this Mac?", 30_000);
    await asked.getByRole('button', { name: 'Remove' }).click();
    await expect.poll(async () => (await identityOf(app)).mode, { timeout: 60_000 }).toBe('local');
    await expect.poll(() => filesContaining(userDataDir, theirs), { timeout: 30_000 }).toEqual([]);
    expect(titles(userDataDir, BEN)).toHaveLength(30);
    await closeApp(app);
    expect(filesContaining(userDataDir, theirs)).toEqual([]);
    expect(filesContaining(userDataDir, others)).not.toEqual([]);
  });
});
