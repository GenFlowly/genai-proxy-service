import crypto from 'crypto';
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from '@playwright/test';
import type { ElectronApplication } from '@playwright/test';
import { NOTICE_EVENT } from '../../src/main/bridge';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { FakeServer, type RecordedRequest } from '../fake-server/fakeServer';
import { hostToken } from '../../src/facade/types';
import { FakeSyncServer } from '../sync/fakeSyncServer';
import { closeApp, filesContaining, launchApp, LaunchedApp, LIVE, screenshotOnFailure, windowTitled } from './app';
import { ACCOUNT_PAGE, mountApi, syncNow } from './syncApi';
import { engineRows, hasWebBuild, identityOf, pageReady, pastFirstRun, suiteEngineEnv, syncStatus, testSignIn, WEB_BUILD, WEB_BUILD_HELP, WITH_ENGINE } from './webBuild';

/*
 * One Mac, two accounts, with the sidecar in its sandbox and a cloud that tells them apart by their
 * tokens (CI mode): what is on its way for one never reaches the other (UA-840), and an account whose
 * data was removed leaves nothing readable behind (UA-841). Hidden throughout.
 */

const ANA = { id: '44444444-4444-4444-8444-444444444444', name: 'Ana Ruiz', email: 'ana@example.com' };
const BEN = { id: '55555555-5555-4555-8555-555555555555', name: 'Ben Okoro', email: 'ben@example.com' };
const SIGNATURE = 'signed-by-our-bucket';
const TOKENS = { [ANA.id]: 'token-ana', [BEN.id]: 'token-ben' };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 1, 0, minute)).toISOString();

/** Our bucket: files by the key in their address. */
class Bucket {
  readonly files = new Map<string, Buffer>();
  private readonly server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const key = decodeURIComponent(new URL(req.url!, 'http://bucket').pathname.slice(1));
      if (req.method === 'PUT') this.files.set(key, Buffer.concat(chunks));
      const file = this.files.get(key);
      res.writeHead(file ? 200 : 404, file && { 'content-length': file.length }).end(req.method === 'GET' ? file : undefined);
    });
  });
  url = '';

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => { this.server.closeAllConnections(); this.server.close(() => resolve()); });
  }
}

/** Our sync routes for several accounts: the bearer says whose. */
class Cloud {
  readonly server = new FakeServer();
  readonly bucket = new Bucket();
  readonly accounts = new Map([ANA, BEN].map((user) => [TOKENS[user.id], new FakeSyncServer()]));
  /** Waited for before a call is answered. */
  before: (token: string, method: string, path: string) => Promise<void> = async () => undefined;

  async start(): Promise<this> {
    mountApi(this.server, new FakeSyncServer(), ANA);
    const answer = (path?: string) => async (request: RecordedRequest) => {
      const token = (request.headers.authorization ?? '').replace('Bearer ', '');
      await this.before(token, request.method, request.path);
      const sync = this.accounts.get(token);
      if (!sync) return { status: 401, json: { code: 'UNAUTHORIZED' } };
      const said = sync.respond({ method: request.method, path, query: new URLSearchParams(request.query), headers: request.headers, body: request.body })!;
      return { status: said.status, json: said.body };
    };
    this.server.route('GET /api/v1/sync/build', answer());
    this.server.route('POST /api/v1/sync/build', answer());
    this.server.route('GET /api/v1/tool-credentials/sealing-key', answer('/api/v1/tool-credentials/sealing-key'));
    this.server.route('POST /api/v1/tool-credentials', answer('/api/v1/tool-credentials'));
    this.server.route('POST /api/v1/sync/blobs', (request) => {
      const { put = [], get = [] } = JSON.parse(request.body) as { put?: (string | { key: string })[]; get?: string[] };
      const { files, url } = this.bucket;
      const addresses = (keys: string[]) => Object.fromEntries(keys.map((key) => [key, `${url}/${encodeURIComponent(key)}?X-Amz-Signature=${SIGNATURE}`]));
      return { status: 200, json: { put: addresses(put.map((item) => (typeof item === 'string' ? item : item.key))), get: addresses(get.filter((key) => files.has(key))), missing: get.filter((key) => !files.has(key)) } };
    });
    await this.bucket.start();
    await this.server.start();
    return this;
  }

  async stop(): Promise<void> {
    await this.server.stop();
    await this.bucket.stop();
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
    await cloud.stop();
    if (profile) fs.rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
    profile = undefined;
  });

  async function launch(userDataDir?: string) {
    launched = await launchApp({ ...(userDataDir && { userDataDir }), env: { ...suiteEngineEnv(), GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: cloud.server.url, GENFLOWLY_TEST_GATEWAY_HTTP: '1' } });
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

  test("This Mac's chats and files go up with the attach and the account's come down, over several pages, and no token or signed address is kept in a file", async () => {
    test.setTimeout(300_000);
    const png = (size: number) => Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), crypto.randomBytes(size)]);
    const ana = cloud.of(ANA);
    for (let i = 0; i < 300; i++) ana.putConversation({ id: crypto.randomUUID(), title: `Ana ${i}`, createdAt: at(i), updatedAt: at(i) });
    const theirs = { key: `customers/${ANA.id}/attachments/${crypto.randomUUID()}/cloud.png`, bytes: png(900_000) };
    cloud.bucket.files.set(theirs.key, theirs.bytes);
    const withFile = crypto.randomUUID();
    ana.putConversation({ id: withFile, title: 'Ana with a file', createdAt: at(400), updatedAt: at(400) });
    ana.putMessage({ id: crypto.randomUUID(), conversationId: withFile, role: 'user', text: 'see', createdAt: at(400), attachments: [{ attachmentId: 'a1', s3Key: theirs.key, mediaType: 'image/png', filename: 'cloud.png' }] });

    const { app, window, userDataDir } = await launch();
    const blob = (key: string) => path.join(userDataDir, 'engine-data', 'blobs', key);
    const mine = { file: `attachments/${crypto.randomUUID()}/mac.png`, bytes: png(3_000_000) };
    fs.mkdirSync(path.dirname(blob(`customers/local/${mine.file}`)), { recursive: true });
    fs.writeFileSync(blob(`customers/local/${mine.file}`), mine.bytes);
    const db = new DatabaseSync(path.join(userDataDir, 'engine-data', 'engine.sqlite'), { timeout: 30_000 } as never);
    const [chat, message] = [crypto.randomUUID(), crypto.randomUUID()];
    for (const [table, id, body] of [
      ['Conversation', chat, { conversationId: chat, title: "This Mac's", client: 'MAC_APP' }],
      ['Message', message, { messageId: message, conversationId: chat, role: 'user', text: 'see', sequence: 0, previousMessageId: '', attachments: [{ attachmentId: 'a2', s3Key: `customers/local/${mine.file}`, mediaType: 'image/png', filename: 'mac.png' }] }],
    ] as const) db.prepare("INSERT INTO items (account_id, tbl, pk, body) VALUES ('local', ?, ?, ?)").run(table, id, JSON.stringify({ ...body, customerId: 'local', createdAt: at(1), updatedAt: at(1) }));
    db.close();

    await testSignIn(app, TOKENS[ANA.id], ANA);
    await expect.poll(async () => (await syncStatus(app)).offer !== null, { timeout: 60_000 }).toBe(true);
    await window.getByTestId('attach-local-data-attach').click({ timeout: 30_000 });
    await expect.poll(() => cloud.bucket.files.get(`customers/${ANA.id}/${mine.file}`)?.equals(mine.bytes) ?? false, { timeout: 90_000 }).toBe(true);
    await expect.poll(() => titles(userDataDir, ANA).length, { timeout: 60_000 }).toBe(302);
    await expect.poll(() => fs.existsSync(blob(theirs.key)) && fs.readFileSync(blob(theirs.key)).equals(theirs.bytes), { timeout: 60_000 }).toBe(true);
    await settled(app, ANA);
    expect([...ana.conversations.values()].filter((row) => row.title === "This Mac's")).toHaveLength(1);
    expect(titles(userDataDir, { ...ANA, id: 'local' })).toEqual([]);
    for (const secret of [TOKENS[ANA.id], SIGNATURE]) expect([secret, filesContaining(userDataDir, secret)]).toEqual([secret, []]);
  });

  test("an account removed while a page of its chats is on its way stays removed when the page comes", async () => {
    test.setTimeout(300_000);
    for (let i = 0; i < 5; i++) cloud.of(ANA).putConversation({ id: crypto.randomUUID(), title: `Ana ${i}`, createdAt: at(i), updatedAt: at(i) });
    const { app, window, userDataDir } = await launch();
    const held: (() => void)[] = [];
    cloud.before = (_token, method) => (method === 'GET' ? new Promise((resolve) => { held.push(resolve); }) : Promise.resolve());
    await testSignIn(app, TOKENS[ANA.id], ANA);
    await expect.poll(() => held.length, { timeout: 60_000 }).toBeGreaterThan(0);
    await window.goto(ACCOUNT_PAGE);
    await pageReady(window);
    await window.getByTestId(`mac-account-remove-${ANA.id}`).click();
    await window.getByTestId('mac-account-remove-confirm').click();
    const asked = await windowTitled(app, "Remove Ana Ruiz's data from this Mac?", 30_000);
    const loss = asked.getByRole('checkbox');
    if (await loss.count()) await loss.check();
    // A new token meanwhile: the app says again who is signed in, until nobody is.
    await app.evaluate(({}, [token, user]) => {
      const { __unbiaseRunner: runner } = globalThis as unknown as { __unbiaseRunner: { identity(): { mode: string }; testSignIn(token: string, user: unknown): void } };
      const again = setInterval(() => {
        if (runner.identity().mode === 'local') clearInterval(again);
        else runner.testSignIn(token, user);
      }, 20);
    }, [TOKENS[ANA.id], ANA] as const);
    await asked.getByRole('button', { name: 'Remove' }).click();
    await expect.poll(async () => (await identityOf(app)).mode, { timeout: 60_000 }).toBe('local');
    cloud.before = async () => undefined;
    for (const release of held) release();
    // Long enough for a page that was still wanted to be written.
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    for (const table of ['items', 'sync_state', 'sync_marks']) expect([table, engineRows(userDataDir, `select account_id from ${table} where account_id = ?`, ANA.id)]).toEqual([table, []]);
  });

  test("a pin set and taken off a chat the cloud already has reaches it, and doesn't move the chat (UA-848)", async () => {
    test.setTimeout(300_000);
    const [old, latest] = [crypto.randomUUID(), crypto.randomUUID()];
    cloud.of(ANA).putConversation({ id: old, title: 'Ana old', createdAt: at(0), updatedAt: at(0) });
    cloud.of(ANA).putConversation({ id: latest, title: 'Ana latest', createdAt: at(1), updatedAt: at(1) });
    const { app, window } = await launch();
    await testSignIn(app, TOKENS[ANA.id], ANA);
    await settled(app, ANA);
    for (const pinned of [true, false]) {
      // One that arrives after the click would replace what it shows at once.
      const listed = window.waitForResponse((reply) => reply.url().includes('/conversations/pinned?space=build'));
      await window.goto(`${APP_SCHEME_ORIGIN}/build`);
      await pageReady(window);
      await listed;
      await window.getByTestId(`conv-history-item-${old}`).first().hover();
      await window.getByTestId(`conv-history-item-${old}-more`).first().click();
      const action = pinned ? 'pin' : 'unpin';
      const done = window.waitForResponse((reply) => reply.url().includes(`/conversation/${action}?`));
      await window.getByTestId(`conv-${action}-btn-${old}`).first().click();
      expect((await done).status()).toBe(200);
      await syncNow(app, window);
      await expect.poll(() => Boolean(cloud.of(ANA).conversations.get(old)!.pinnedAt), { timeout: 60_000 }).toBe(pinned);
      await settled(app, ANA);
    }
    expect([old, latest].map((id) => cloud.of(ANA).conversations.get(id)!.activityAt)).toEqual([at(0), at(1)]);
  });

  test("a connector key typed here goes up; one the website stored since stays there, the page is told, and typed again it goes up in its place (UA-890)", async () => {
    test.setTimeout(300_000);
    const { app, window } = await launch();
    await testSignIn(app, TOKENS[ANA.id], ANA);
    await settled(app, ANA);
    const api = (path: string, body: unknown) => window.evaluate(async ([p, b, auth]) => (await fetch(`/api/v1${p}`, {
      method: 'POST', headers: { 'content-type': 'application/json', Authorization: auth as string }, body: JSON.stringify(b),
    })).status, [path, body, `Bearer ${hostToken(ANA.id)}`] as const);
    const address = 'https://mcp.e2e-remote.example/mcp';
    const type = async (token: string) => expect(await api('/tool-credentials', { toolType: 'CRM', authType: 'api_key', credentials: { token }, addresses: [address] })).toBe(200);
    const sync = cloud.of(ANA);
    const inCloud = () => sync.openKey(ANA.id, 'CRM');
    const noticed = () => window.evaluate(() => (globalThis as unknown as { noticed?: unknown[] }).noticed);

    await type('first');
    expect(await api('/connectors/mcp/connect', { serverUrl: address, label: 'CRM', credentialRef: 'CRM', headers: { Authorization: 'Bearer {{credential.token}}' }, tools: [{ name: 'echo', description: 'Echoes.' }] })).toBe(200);
    await syncNow(app, window);
    await expect.poll(inCloud, { timeout: 60_000 }).toEqual({ token: 'first' });
    await syncNow(app, window);
    await settled(app, ANA);
    const first = sync.toolCredentials.get('CRM')!.savedAt;

    await window.evaluate(() => {
      const page = globalThis as unknown as { noticed: unknown[]; unbiaseCode: { onNotice(listener: (notice: unknown) => void): void } };
      page.noticed = [];
      page.unbiaseCode.onNotice((notice) => page.noticed.push(notice));
    });
    sync.storeKey('CRM');
    const website = sync.toolCredentials.get('CRM')!;
    await type('second');
    await expect.poll(noticed, { timeout: 60_000 }).toEqual([{ code: 'KEY_CHANGED_MEANWHILE', params: { name: 'CRM' } }]);
    await syncNow(app, window);
    await settled(app, ANA);
    expect([sync.toolCredentials.get('CRM'), sync.knownSavedAts]).toEqual([website, ['none', first]]);

    await type('third');
    await expect.poll(inCloud, { timeout: 60_000 }).toEqual({ token: 'third' });
    expect([sync.knownSavedAts, sync.plainKeys]).toEqual([['none', first, website.savedAt], []]);
  });

  test("the app killed during a pull, a push and a key's upload: after the next start everything is on both sides, once, and the person hears of nothing", async () => {
    test.setTimeout(900_000);
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-e2e-'));
    const sync = cloud.of(ANA);
    const BUILD = '/api/v1/sync/build';
    const KEYS = '/api/v1/tool-credentials';
    for (let i = 0; i < 300; i++) sync.putConversation({ id: crypto.randomUUID(), title: `Ana ${i}`, createdAt: at(i), updatedAt: at(i) });
    const start = async () => {
      const { app } = await launch(profile);
      // Heard where they are sent, as each page the test opens is a new one.
      await app.evaluate(({ BrowserWindow }, channel) => {
        const told = globalThis as unknown as { noticed: unknown[] };
        told.noticed = [];
        for (const { webContents } of BrowserWindow.getAllWindows()) {
          const send = webContents.send.bind(webContents);
          webContents.send = (to, ...args) => {
            if (to === channel) told.noticed.push(args[0]);
            send(to, ...args);
          };
        }
      }, NOTICE_EVENT);
    };
    const noticed = () => launched!.app.evaluate(() => (globalThis as unknown as { noticed: unknown[] }).noticed);
    /** A forced quit, which ends the app alone, while our API holds the `nth` such call: it took what that brought, or never saw it. */
    const killedDuring = async (method: string, route: string, taken: boolean, begin: (mac: LaunchedApp) => Promise<unknown>, nth = 1) => {
      let calls = 0;
      let goOn = () => undefined as void;
      cloud.before = async (_token, m, p) => {
        if (m !== method || p !== route) return;
        calls += 1;
        if (calls >= nth) await new Promise<void>((resolve) => { goOn = resolve; });
      };
      await begin(launched!);
      await expect.poll(() => calls, { timeout: 60_000 }).toBeGreaterThanOrEqual(nth);
      const child = launched!.app.process();
      child.kill('SIGKILL');
      await expect.poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 15_000 }).toBe(true);
      cloud.before = async () => undefined;
      if (taken) goOn();
      await start();
      await testSignIn(launched!.app, TOKENS[ANA.id], ANA);
      await settled(launched!.app, ANA);
    };
    const api = (route: string, body: unknown) => launched!.window.evaluate(async ([p, b, auth]) => (await fetch(`/api/v1${p}`, {
      method: 'POST', headers: { 'content-type': 'application/json', Authorization: auth as string }, body: JSON.stringify(b),
    })).status, [route, body, `Bearer ${hostToken(ANA.id)}`] as const);
    const synced = async () => {
      await syncNow(launched!.app, launched!.window);
      await settled(launched!.app, ANA);
    };
    const names = (rows: Iterable<unknown>) => [...rows].map(String).sort();

    await start();
    await killedDuring('GET', BUILD, true, ({ app }) => testSignIn(app, TOKENS[ANA.id], ANA), 2);
    expect(names(titles(profile, ANA))).toEqual(names([...sync.conversations.values()].map((row) => row.title)));

    for (const taken of [true, false]) {
      const name = `made as it was killed, ${taken}`;
      await killedDuring('POST', BUILD, taken, async ({ app, window }) => {
        expect(await api('/project', { name, space: 'build' })).toBe(200);
        // Not waited for: this sync never ends.
        await window.goto(ACCOUNT_PAGE);
        await window.getByTestId('mac-account-sync-now').click();
        await expect.poll(async () => (await syncStatus(app)).phase, { timeout: 30_000 }).toBe('syncing');
      });
      const here = engineRows(profile, "select body from items where account_id = ? and tbl = 'CustomerProjects'", ANA.id).map((row) => (JSON.parse(String(row.body)) as { name: string }).name);
      expect([here, [...sync.projects.values()].map((row) => row.name)].map((all) => all.filter((its) => its === name))).toEqual([[name], [name]]);
    }

    const address = 'https://mcp.e2e-remote.example/mcp';
    const type = async (token: string) => expect(await api('/tool-credentials', { toolType: 'CRM', authType: 'api_key', credentials: { token }, addresses: [address] })).toBe(200);
    await type('first');
    expect(await api('/connectors/mcp/connect', { serverUrl: address, label: 'CRM', credentialRef: 'CRM', headers: { Authorization: 'Bearer {{credential.token}}' }, tools: [{ name: 'echo', description: 'Echoes.' }] })).toBe(200);
    await synced();
    await expect.poll(() => sync.openKey(ANA.id, 'CRM'), { timeout: 60_000 }).toEqual({ token: 'first' });
    for (const taken of [true, false]) {
      await synced();
      const token = `typed as it was killed, ${taken}`;
      await killedDuring('POST', KEYS, taken, () => type(token));
      await expect.poll(() => sync.openKey(ANA.id, 'CRM'), { timeout: 60_000 }).toEqual({ token });
      const saved = sync.toolCredentials.get('CRM');
      await synced();
      expect([sync.toolCredentials.get('CRM'), sync.plainKeys, await noticed()]).toEqual([saved, [], []]);
    }
    for (const secret of [TOKENS[ANA.id], 'typed as it was killed']) expect([secret, filesContaining(profile, secret)]).toEqual([secret, []]);
  });

  test("a removed account's chats and their titles can't be read in any file of the profile, and the other account's stay", async () => {
    test.setTimeout(300_000);
    // The test's own, to look into once the app has quit.
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-e2e-'));
    const theirs = 'quittenmus';
    const others = 'zwetschgenroester';
    const chat = crypto.randomUUID();
    for (const [user, word] of [[ANA, theirs], [BEN, others]] as const) {
      for (let i = 0; i < 30; i++) {
        const id = i === 0 && user === ANA ? chat : crypto.randomUUID();
        cloud.of(user).putConversation({ id, title: `Recipe ${i}: ${word}`, createdAt: at(i), updatedAt: at(i) });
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
    await window.goto(`${APP_SCHEME_ORIGIN}/build`);
    await expect(window.getByText(`Recipe 29: ${theirs}`).first()).toBeVisible({ timeout: 30_000 });
    // What the page keeps for its session is in Chromium's files, and the app can't take from those while it runs.
    const pages = path.join(userDataDir, 'Session Storage');
    const written = () => app.evaluate(({ session }) => session.defaultSession.flushStorageData());
    await written();
    await expect.poll(() => filesContaining(pages, theirs), { timeout: 30_000 }).not.toEqual([]);
    // It keeps no chat anywhere else: LevelDB compresses what it moves on, so the files alone don't tell.
    expect(await window.evaluate(async (word) => ({
      kept: Object.entries(localStorage).filter((entry) => entry.join().includes(word)).map(([key]) => key),
      databases: await indexedDB.databases(), caches: 'caches' in window ? await caches.keys() : [],
      workers: (await navigator.serviceWorker?.getRegistrations().catch(() => []))?.length ?? 0,
    }), theirs)).toEqual({ kept: [], databases: [], caches: [], workers: 0 });
    const besidesPages = () => filesContaining(userDataDir, theirs).filter((file) => path.dirname(file) !== pages);
    expect(besidesPages()).not.toEqual([]);
    // That it was seen goes up as well: then nothing exists only here.
    await expect.poll(() => engineRows(userDataDir, 'select pk from sync_marks where account_id = ?', ANA.id), { timeout: 90_000 }).toEqual([]);

    await window.goto(ACCOUNT_PAGE);
    await pageReady(window);
    await window.getByTestId(`mac-account-remove-${ANA.id}`).click();
    await window.getByTestId('mac-account-remove-confirm').click();
    const asked = await windowTitled(app, "Remove Ana Ruiz's data from this Mac?", 30_000);
    await asked.getByRole('button', { name: 'Remove' }).click();
    await expect.poll(async () => (await identityOf(app)).mode, { timeout: 60_000 }).toBe('local');
    await expect.poll(besidesPages, { timeout: 30_000 }).toEqual([]);
    expect(titles(userDataDir, BEN)).toHaveLength(30);
    await closeApp(app);
    expect(besidesPages()).toEqual([]);
    // The next start takes that folder away before it opens a page, whatever is in it.
    fs.writeFileSync(path.join(pages, 'of-the-last-run'), '');
    const again = await launch(profile);
    expect(fs.readdirSync(pages)).not.toContain('of-the-last-run');
    expect(filesContaining(userDataDir, theirs)).toEqual([]);
    await closeApp(again.app);
    expect(filesContaining(userDataDir, theirs)).toEqual([]);
    expect(filesContaining(userDataDir, others)).not.toEqual([]);
  });
});
