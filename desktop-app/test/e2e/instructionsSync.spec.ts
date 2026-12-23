import { expect, Page, test } from '@playwright/test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { HOST_TOKEN_MARKER } from '../../src/facade/types';
import { BuildStore } from '../../src/store/buildStore';
import { FakeServer, RecordedRequest } from '../fake-server/fakeServer';
import { vendorGuard, VendorGuard } from '../security/vendorGuard';
import { FakeSyncServer } from '../sync/fakeSyncServer';
import { closeApp, launchApp, LaunchedApp, LIVE, screenshot, screenshotOnFailure, screenshotsDir } from './app';
import { fakeCliEnv, hasWebBuild, identityOf, pageReady, rows, splashGone, syncStatus, testSignIn, WEB_BUILD, WEB_BUILD_HELP } from './webBuild';

/*
 * Instructions and parts in the signed-in sync (UA-549), CI mode: two profiles of the Mac app, one
 * at a time, against the fake server's sync route. This Mac makes a part and an instruction that
 * follows it, signs in and attaches them; the other profile pulls them and changes the part; the
 * first pulls the follower's new text, edits the instruction and deletes it; the second gets the
 * tombstone. Then a change made on the website is pulled, and an instruction placing a Library part
 * the server doesn't have yet waits (SYNC_UNKNOWN_PART) until the part is there. Every launch is
 * hidden.
 */

const USER = { id: '11111111-1111-4111-8111-111111111111', name: 'Neel K', email: 'n@example.com' };
const TOKEN = 'e2e-instructions-sync-token';
const ACCOUNT = `${APP_SCHEME_ORIGIN}/settings/mac-app/account`;
const AUTH = { Authorization: `Bearer ${HOST_TOKEN_MARKER}` };
const LIBRARY_PART = 'PRT-5d6e7f80-9a1b-4c2d-8e3f-4a5b6c7d8e9f';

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

/** One call to the facade from the page, as the page makes them. */
function api(page: Page, method: string, apiPath: string, body?: unknown): Promise<{ status: number; body: Record<string, unknown> | null }> {
  return page.evaluate(async ({ method, apiPath, body, auth }) => {
    const r = await fetch(`/api/v1${apiPath}`, { method, headers: { 'content-type': 'application/json', ...auth }, ...(body !== undefined && { body: JSON.stringify(body) }) });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  }, { method, apiPath, body, auth: AUTH });
}

/** Saves a draft over the published version and commits it through the versioning routes. */
async function commit(page: Page, type: 'instructions' | 'parts', id: string, snapshot: unknown): Promise<number> {
  const current = (await api(page, 'GET', `/versioning/${type}/${id}/draft`)).body!;
  const saved = await api(page, 'PUT', `/versioning/${type}/${id}/draft`, { baseVersion: current.publishedVersion, rev: (current.draft as { rev: number } | null)?.rev ?? null, snapshot });
  expect(saved.status).toBe(200);
  const done = await api(page, 'POST', `/versioning/${type}/${id}/commit`, { rev: (saved.body!.draft as { rev: number }).rev });
  expect(done.status).toBe(200);
  return done.body!.version as number;
}

test.describe('Instructions and parts in the signed-in sync (UA-549), CI mode', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(LIVE, 'CI mode only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let guard: VendorGuard;
  let server: FakeServer;
  let sync: FakeSyncServer;
  let launched: LaunchedApp | undefined;
  const profiles = { mac: '', other: '' };
  const ids = { part: '', instruction: '' };

  test.beforeAll(async () => {
    guard = vendorGuard();
    profiles.mac = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-ins-sync-mac-'));
    profiles.other = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-ins-sync-other-'));
    sync = await new FakeSyncServer().start();
    server = await new FakeServer().start();
    mountApi(server, sync);
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
  });

  test.afterAll(async () => {
    await server.stop();
    sync.stop();
    for (const dir of Object.values(profiles)) fs.rmSync(dir, { recursive: true, force: true });
    expect(guard.changed()).toEqual([]);
  });

  async function launch(profile: string): Promise<LaunchedApp> {
    launched = await launchApp({ userDataDir: profile, env: { GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: server.url, GENFLOWLY_TEST_UPDATE_DELAY_MS: '600000', ...fakeCliEnv('codex', 'happy-path') } });
    await pageReady(launched.window);
    return launched;
  }

  async function signIn(app: LaunchedApp['app']): Promise<void> {
    await testSignIn(app, TOKEN, USER);
    await expect.poll(async () => (await identityOf(app)).mode).toBe('signedIn');
  }

  /** Sync now on the Account page, then wait for the run to end with `pending` rows left to push (none by default). */
  async function syncNow({ app, window }: LaunchedApp, pending = 0): Promise<void> {
    await window.goto(ACCOUNT);
    const button = window.getByTestId('mac-account-sync-now');
    await expect(button).toBeEnabled({ timeout: 15_000 });
    await button.click();
    await expect.poll(async () => (await syncStatus(app)).phase, { timeout: 20_000 }).not.toBe('syncing');
    await expect.poll(async () => (await syncStatus(app)).pendingCount, { timeout: 20_000 }).toBe(pending);
  }

  test('1. This Mac makes a part and an instruction that follows it; signing in offers them and Attach pushes both, the part first', async () => {
    const { app, window } = await launch(profiles.mac);
    const part = await api(window, 'POST', '/part', { name: 'Citations', text: 'Cite sources.' });
    expect(part.status).toBe(200);
    const started = await api(window, 'POST', '/instruction/draft', { name: 'Analyst', blocks: [{ type: 'text', text: 'You are an analyst.' }, { type: 'part', partId: part.body!.id, version: null }] });
    expect(await commit(window, 'instructions', started.body!.id as string, { name: 'Analyst', blocks: [{ type: 'text', text: 'You are an analyst.' }, { type: 'part', partId: part.body!.id, version: null }] })).toBe(1);

    await signIn(app);
    const dialog = window.getByTestId('attach-local-data-dialog');
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    expect((await syncStatus(app)).offer).toMatchObject({ instructions: 1, parts: 1 });
    await expect(dialog).toContainText('1 instruction and 1 part');
    await screenshot(app, path.join(screenshotsDir(test.info()), '33-attach-instructions-and-parts.png'));
    await window.getByTestId('attach-local-data-attach').click();
    await expect.poll(() => sync.instructions.size, { timeout: 20_000 }).toBe(1);
    await expect.poll(async () => (await syncStatus(app)).pendingCount, { timeout: 20_000 }).toBe(0);
    ids.part = [...sync.parts.keys()][0];
    ids.instruction = [...sync.instructions.keys()][0];
    expect(sync.textOf(ids.instruction)).toBe('You are an analyst.\n\nCite sources.');
    expect(await rows(app, 'select id, version from build_instructions')).toEqual([{ id: ids.instruction, version: 1 }]);
    const pushed = sync.pushes.map((push) => Object.keys(push as object));
    expect(pushed.findIndex((tables) => tables.includes('parts'))).toBeLessThan(pushed.findIndex((tables) => tables.includes('instructions')));
  });

  test('2. the other profile signs in, pulls both, and changes the part: its follower and the server take the new text', async () => {
    const opened = await launch(profiles.other);
    await signIn(opened.app);
    await expect.poll(async () => (await rows(opened.app, 'select count(*) as n from build_instructions'))[0].n, { timeout: 20_000 }).toBe(1);
    expect(await rows(opened.app, 'select id, origin, role from build_parts')).toEqual([{ id: ids.part, origin: 'account', role: 'OWNER' }]);
    const pulled = await api(opened.window, 'GET', `/instruction/version?instructionId=${ids.instruction}&version=1`);
    expect(pulled.body).toMatchObject({ instruction: 'You are an analyst.\n\nCite sources.', parts: [{ partId: ids.part, name: 'Citations' }] });

    expect(await commit(opened.window, 'parts', ids.part, { name: 'Citations', text: 'Cite every source with a link.' })).toBe(2);
    const followed = await api(opened.window, 'GET', `/instruction/version?instructionId=${ids.instruction}&version=2`);
    expect(followed.body).toMatchObject({ instruction: 'You are an analyst.\n\nCite every source with a link.' });
    await syncNow(opened);
    expect(sync.textOf(ids.instruction)).toBe('You are an analyst.\n\nCite every source with a link.');
    expect((sync.parts.get(ids.part)!.versions.at(-1) as { text: string }).text).toBe('Cite every source with a link.');
  });

  test('3. This Mac pulls the follower\'s new text, edits the instruction, and deletes it', async () => {
    const opened = await launch(profiles.mac);
    await signIn(opened.app);
    await syncNow(opened);
    const latest = (await rows<{ version: number }>(opened.app, 'select version from build_instructions where id = ?', ids.instruction))[0].version;
    const current = await api(opened.window, 'GET', `/instruction/version?instructionId=${ids.instruction}&version=${latest}`);
    expect(current.body).toMatchObject({ instruction: 'You are an analyst.\n\nCite every source with a link.' });

    await commit(opened.window, 'instructions', ids.instruction, { name: 'Analyst', blocks: [{ type: 'text', text: 'You are a careful analyst.' }, { type: 'part', partId: ids.part, version: null }] });
    await syncNow(opened);
    expect(sync.textOf(ids.instruction)).toBe('You are a careful analyst.\n\nCite every source with a link.');

    expect(await api(opened.window, 'DELETE', `/instruction/${ids.instruction}`)).toMatchObject({ status: 200 });
    await syncNow(opened);
    expect(sync.instructions.get(ids.instruction)!.deletedAt).toBeTruthy();
    expect(await api(opened.window, 'GET', `/parts/${ids.part}/followers`)).toMatchObject({ status: 200, body: { followers: [] } });
  });

  test('4. the other profile gets the delete, and keeps the part', async () => {
    const opened = await launch(profiles.other);
    await signIn(opened.app);
    await syncNow(opened);
    expect(await rows(opened.app, 'select deleted_at is not null as gone from build_instructions where id = ?', ids.instruction)).toEqual([{ gone: 1 }]);
    expect(await rows(opened.app, 'select version, deleted_at from build_parts where id = ?', ids.part)).toEqual([{ version: 2, deleted_at: null }]);
    expect(await api(opened.window, 'GET', `/parts/${ids.part}`)).toMatchObject({ status: 200, body: { text: 'Cite every source with a link.' } });
  });

  test('5. a change made on the website is pulled: the part takes its new text, and the Account page counts what the account keeps here', async () => {
    sync.putPart({ id: ids.part, name: 'Citations', text: 'Cite every source with a link and a date.' });
    const opened = await launch(profiles.mac);
    await signIn(opened.app);
    await syncNow(opened);
    expect(await api(opened.window, 'GET', `/parts/${ids.part}`)).toMatchObject({ status: 200, body: { text: 'Cite every source with a link and a date.', version: 3 } });
    await expect(opened.window.getByTestId(`mac-account-partition-${USER.id}`)).toContainText('1 parts');
    await splashGone(opened.window);
    await screenshot(opened.app, path.join(screenshotsDir(test.info()), '33-account-counts.png'));
  });

  test('6. an instruction placing a Library part the server doesn\'t have yet waits as pending (SYNC_UNKNOWN_PART), and goes once the part is there', async () => {
    // As the store holds them after edits made while the account was cached: the Library part read-only, someone else's, which the
    // server has forgotten until the website publishes it again; the instruction that places it, committed here and not pushed yet.
    const instructionId = '7e8f9a0b-1c2d-4e3f-8a4b-5c6d7e8f9a0b';
    const blocks = [{ type: 'text' as const, text: 'You write the memo.' }, { type: 'part' as const, partId: LIBRARY_PART, version: null }];
    const store = new BuildStore(path.join(profiles.mac, 'agent-data', 'index.sqlite'));
    try {
      store.putPart(USER.id, { id: LIBRARY_PART, origin: 'account', role: 'VIEW', pendingSync: false, snapshot: { id: LIBRARY_PART, version: 1, name: 'House style', text: 'Write plainly.', creatorName: 'maria' } });
      const snapshot = { name: 'Memo writer', instruction: 'You write the memo.\n\nWrite plainly.', blocks, frozen: { [LIBRARY_PART]: { name: 'House style', version: 1, text: 'Write plainly.' } } };
      store.putInstruction(USER.id, { id: instructionId, origin: 'account', role: 'OWNER', version: 1, pendingSync: true, snapshot });
      store.addInstructionVersion(USER.id, instructionId, { snapshot, reason: 'CREATED' });
    } finally {
      store.close();
    }
    const opened = await launch(profiles.mac);
    await signIn(opened.app);
    await syncNow(opened, 1);
    expect([...sync.instructions.values()].some((item) => item.clientId === instructionId)).toBe(false);
    expect(await rows(opened.app, 'select pending_sync from build_instructions where id = ?', instructionId)).toEqual([{ pending_sync: 1 }]);
    expect(JSON.stringify(sync.pushes)).toContain(instructionId);

    sync.putPart({ id: LIBRARY_PART, name: 'House style', text: 'Write plainly.', creator: 'someone-else', role: 'VIEW', creatorName: 'maria', visibility: 'public' });
    await syncNow(opened);
    const pushed = [...sync.instructions.values()].find((item) => item.clientId === instructionId);
    expect(pushed).toBeDefined();
    expect(sync.textOf(pushed!.id)).toBe('You write the memo.\n\nWrite plainly.');
    expect(await rows(opened.app, 'select id, pending_sync from build_instructions where deleted_at is null')).toEqual([{ id: pushed!.id, pending_sync: 0 }]);
    expect(await rows(opened.app, 'select role, pending_sync from build_parts where id = ?', LIBRARY_PART)).toEqual([{ role: 'VIEW', pending_sync: 0 }]);
    expect(JSON.stringify(sync.pushes)).not.toContain(`"parts":[{"id":"${LIBRARY_PART}"`);
  });
});
