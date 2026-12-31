import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { version as VERSION } from '../../package.json';
import { wrapForDevice } from '../../src/engine/deviceKeys';
import { checkTree } from '../../src/engine/package';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { SECRETS_FILE } from '../../src/runner/secrets';
import { makeFakeEngine } from '../fake-engine';
import { FakeEnginePackage, FakeServer } from '../fake-server/fakeServer';
import { FakeOpenAi, VendorCall } from '../fake-vendor/openai';
import { vendorGuard, VendorGuard } from '../security/vendorGuard';
import { FakeSyncServer } from '../sync/fakeSyncServer';
import { closeApp, goOn, launchApp, LaunchedApp, LIVE, screenshot, screenshotOnFailure, screenshotsDir, windowPresence, windowTitled } from './app';
import { MAC_TOAST, ProbeTarget } from './connectivityProbe';
import { ACCOUNT_PAGE, mountApi, syncNow } from './syncApi';
import { bridge, updateKind, updates } from './updates';
import {
  approveRun, bundledAgent, contractProblems, engineRows, facadeCalls, fakeCliEnv, hasWebBuild, identityOf, launchLog, pageReady, recordFrames, startTurn, suiteEngineEnv,
  syncStatus, testSignIn, turnFrames, WEB_BUILD, WEB_BUILD_HELP, WITH_ENGINE,
} from './webBuild';

/*
 * The hidden live script (UA-646, I-9 phase 5): one pass over the Mac app with the real engine
 * sidecar from this checkout (E2E_ENGINE=1), on one fresh profile, every phase gate's check in
 * order. A fresh Mac with no account: the consent and the setup wizard with one LLM key, a Chat
 * turn and a Build turn as This Mac, the no-internet state. Then an account: the sign-in, the
 * attach offer and the sync against the fake sync server, a Chat conversation pulled from the
 * cloud and continued here, a memory learned here going up as operations, a key set on this Mac
 * going up sealed and a key coming down for this Mac's device key, the Devices list, the sign-out
 * that removes the account's keys (the toast), the device revoked, and the update from this release
 * to the next with its engine package downloaded first. No real vendor is called: the gateway is
 * pointed at the fake OpenAI, our API is the fake server, and every key is a made-up one. With
 * E2E_LIVE_KEYS ({"openai": "<key>"}) the gateway reaches the real vendor with that key instead,
 * and the steps that only make sense against the fake are skipped by name. Hidden throughout:
 * nothing of it is on screen.
 *
 *   E2E_ENGINE=1 npx playwright test test/e2e/liveScript.spec.ts     (or: npm run live:script)
 */

const USER = { id: '22222222-2222-4222-8222-222222222222', name: 'Neel K', email: 'n@example.com' };
const TOKEN = 'e2e-live-token-1';
/** Made-up keys of repeats, so no secret scanner takes them for real ones. */
const FAKE_KEY = `sk-e2e-live-${'l'.repeat(24)}`;
const CLOUD_KEY = `sk-ant-e2e-${'d'.repeat(24)}`;
/** Real keys, when the owner runs the script against the vendors: {"openai": "<key>"}. */
const LIVE_KEYS: { openai?: string } | null = process.env.E2E_LIVE_KEYS ? (JSON.parse(process.env.E2E_LIVE_KEYS) as { openai?: string }) : null;
const KEY = LIVE_KEYS?.openai ?? FAKE_KEY;
const MEMORY_TEXT = 'Lives in Porto.';
const TURN_MS = 120_000;
const NEXT = VERSION.replace(/\d+$/, (patch) => String(Number(patch) + 1));
const ENGINE_NEXT = '0.1.1';

interface EngineProbe {
  __unbiaseRunner?: { engine(): { state: { kind: string; version?: string }; pid: number | null } | null };
}

const engineOf = (app: ElectronApplication) => app.evaluate(() => (globalThis as unknown as EngineProbe).__unbiaseRunner!.engine());

function gitRepo(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-ws-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

/** The fake OpenAI's reply to a call: the memory extraction (hosts/mac/prompts) gets one operation, everything else the greeting. */
function vendorWords(call: VendorCall): string[] {
  if (call.body.includes('long-term memory')) return [JSON.stringify({ operations: [{ op: 'ADD', text: MEMORY_TEXT, kind: 'CORE', category: 'profile', reason: 'The person said so.' }] })];
  return ['Hel', 'lo ', 'from ', 'the ', 'fake.'];
}

/** The vault's names in a namespace, read from the profile's secrets file (never a value). */
function vaultNames(profile: string, namespace: string): string[] {
  const file = path.join(profile, SECRETS_FILE);
  if (!fs.existsSync(file)) return [];
  return Object.keys((JSON.parse(fs.readFileSync(file, 'utf8')) as { namespaces: Record<string, Record<string, unknown>> }).namespaces[namespace] ?? {});
}

/** The next release's engine package: a fake engine tree manifested and zipped as scripts/engine/build.js does. */
function enginePackage(version: string): FakeEnginePackage {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const build = require('../../scripts/engine/build.js') as { writeManifest(root: string, version: string): { sha256: string }; writeZip(root: string, files: string[], zipPath: string): number };
  /* eslint-enable @typescript-eslint/no-require-imports */
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-live-engine-')));
  const tree = makeFakeEngine(path.join(root, 'tree'));
  fs.mkdirSync(path.join(tree, 'hosts', 'mac'), { recursive: true });
  fs.writeFileSync(path.join(tree, 'hosts', 'mac', 'VERSION'), `${version}\n`);
  const { sha256: manifestSha256 } = build.writeManifest(tree, version);
  const files = (JSON.parse(fs.readFileSync(path.join(tree, 'engine-manifest.json'), 'utf8')) as { files: { path: string }[] }).files.map((f) => f.path);
  const zipPath = path.join(root, `engine-${version}.zip`);
  const bytes = build.writeZip(tree, files, zipPath);
  const zip = fs.readFileSync(zipPath);
  fs.rmSync(root, { recursive: true, force: true });
  return { version, bytes, sha256: crypto.createHash('sha256').update(zip).digest('hex'), manifestSha256, minimumMacOS: '14.0', zip };
}

/**
 * The Models card as the wizard leaves it (UA-667): the vendor whose key is on this Mac is switched on
 * with its default model chosen by the key save itself, so nobody toggles anything before the first turn.
 */
async function modelIsOn(window: Page, vendor: string): Promise<void> {
  const toggle = window.getByTestId(`vendor-toggle-${vendor}`);
  await expect(toggle).toBeVisible({ timeout: 30_000 });
  await expect(toggle).toBeChecked({ timeout: 30_000 });
  const model = window.getByTestId(`model-select-${vendor}`);
  await expect(model).toBeVisible({ timeout: 15_000 });
  expect(await model.inputValue()).not.toBe('');
}

/**
 * The Models card before a turn: as This Mac it is already on (step 1 checks that); as the account the card
 * follows the cloud's preferences, which know nothing of this Mac's key save, so the switch is turned on here.
 */
async function modelOn(window: Page, vendor: string): Promise<void> {
  const toggle = window.getByTestId(`vendor-toggle-${vendor}`);
  await expect(toggle).toBeVisible({ timeout: 30_000 });
  await expect(toggle).toBeEnabled({ timeout: 30_000 });
  if (!(await toggle.isChecked())) await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(window.getByTestId(`model-select-${vendor}`)).toBeVisible({ timeout: 15_000 });
}

/** A Chat turn from the composer as a person makes it: the prompt typed, Send; every frame recorded. */
async function chatTurn(window: Page, prompt: string): Promise<Record<string, unknown>[]> {
  await modelOn(window, 'OPENAI');
  await recordFrames(window);
  await window.getByRole('textbox').first().fill(prompt);
  await window.getByTestId('generate-button').click();
  const all = await turnFrames(window, TURN_MS);
  // The stream contract (streamSchema.json) describes a coding turn's activity; a Chat turn's LLM and memory steps are activity v2's own.
  expect(contractProblems(all.filter((frame) => frame.t !== 'ac'))).toEqual([]);
  expect(all[0]).toMatchObject({ t: 'run' });
  expect(all.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
  return all;
}

/** The reply's text from a turn's frames. */
const replyText = (all: Record<string, unknown>[]) => all.filter((frame) => frame.t === 'c').map((frame) => String(frame.v)).join('');

/** The conversation id in the window's Chat URL, once the turn has one. */
async function chatConversationId(window: Page): Promise<string> {
  await expect(window).toHaveURL(/\/chat\/[^/?#]+$/, { timeout: 30_000 });
  return decodeURIComponent(new URL(window.url()).pathname.split('/')[2]);
}

/** The wizard's vendor picker, native select or the library's own. */
async function pickVendor(window: Page, label: string): Promise<void> {
  const picker = window.getByTestId('onboarding-llm-vendor-select');
  await expect(picker).toBeVisible({ timeout: 30_000 });
  const select = (await picker.evaluate((el) => el.tagName.toLowerCase())) === 'select' ? picker : picker.locator('select').first();
  if (await select.count()) {
    await select.selectOption({ label });
    return;
  }
  await picker.click();
  await window.getByRole('option', { name: label }).click();
}

test.describe('The hidden live script (UA-646): a fresh Mac, an account, the update', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(LIVE, 'CI mode only');
  test.skip(!WITH_ENGINE, 'set E2E_ENGINE=1: the live script runs the real sidecar from this checkout');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let guard: VendorGuard;
  let profile: string;
  let repo: string;
  let server: FakeServer;
  let sync: FakeSyncServer;
  let vendor: FakeOpenAi;
  const target = new ProbeTarget();
  let launched: LaunchedApp | undefined;
  let chatId = '';
  let pulledId = '';
  /** This Mac as the fake registry knows it: the device key's public half from its registration. */
  let device: { id: string; name: string; publicKey: string } | null = null;
  let revoked = false;
  /** The account's keys the cloud holds for this Mac, as the fake's keys route hands them down. */
  const cloudKeys: Record<string, unknown>[] = [];

  const app = () => launched!.app;
  const page = () => launched!.window;
  const shot = (name: string) => screenshot(app(), path.join(screenshotsDir(test.info()), `60-live-${name}.png`));
  const memories = () => engineRows(profile, "select pk, account_id from items where tbl = 'CustomerMemory' and pk like 'MEM#%'");

  /** The fake registry (UA-633): this Mac registers at every sign-in, the account lists and revokes it, the keys come down for it. */
  /** The first registration fails: without one the cloud says nothing of the account's keys, and gives this Mac none. */
  function mountDevices(): void {
    let registrations = 0;
    server.route('POST /api/v1/devices', (request) => {
      registrations += 1;
      if (registrations === 1) return { status: 503, json: { code: 'UNAVAILABLE' } };
      const body = JSON.parse(request.body) as { deviceId: string; name: string; publicKey: string; alg: string; appVersion: string };
      if (revoked) return { status: 403, json: { code: 'DEVICE_REVOKED' } };
      device = { id: body.deviceId, name: body.name, publicKey: body.publicKey };
      return { json: { device: { id: body.deviceId, name: body.name, appVersion: body.appVersion, registeredAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), revokedAt: null } } };
    });
    const listed = () => (device ? [{ id: device.id, name: device.name, appVersion: VERSION, registeredAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(), revokedAt: revoked ? new Date().toISOString() : null, current: true }] : []);
    server.route('GET /api/v1/devices', () => ({ json: { devices: listed() } }));
    server.route('POST /api/v1/devices/:deviceId/revoke', (request) => {
      if (!device || request.params.deviceId !== device.id) return { status: 404, json: { code: 'DEVICE_NOT_FOUND' } };
      revoked = true;
      return { json: listed()[0] };
    });
    server.route('GET /api/v1/devices/:deviceId/keys', (request) => {
      if (revoked) return { status: 403, json: { code: 'DEVICE_REVOKED' } };
      if (!device || request.params.deviceId !== device.id) return { status: 404, json: { code: 'DEVICE_NOT_FOUND' } };
      return { json: { keys: cloudKeys, now: new Date().toISOString() } };
    });
  }

  test.beforeAll(async () => {
    guard = vendorGuard();
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-live-'));
    repo = gitRepo();
    server = await new FakeServer().start();
    sync = await new FakeSyncServer().start();
    vendor = await new FakeOpenAi({ words: vendorWords }).start();
    await target.open();
    launched = await launchApp({
      userDataDir: profile,
      env: {
        ...suiteEngineEnv(),
        GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD,
        GENFLOWLY_API_ORIGIN: server.url,
        GENFLOWLY_TEST_FOLDER: repo,
        ...fakeCliEnv('codex', 'edit-files'),
        ...(LIVE_KEYS ? {} : { GENFLOWLY_GATEWAY_OPENAI_URL: vendor.url, GENFLOWLY_TEST_GATEWAY_HTTP: '1' }),
        ...target.env(),
        GENFLOWLY_TEST_UPDATER: 'fake',
        GENFLOWLY_TEST_UPDATE_DELAY_MS: '600000',
      },
    });
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
  });

  test.afterAll(async () => {
    await closeApp(launched?.app);
    launched = undefined;
    await vendor.stop();
    await server.stop();
    sync.stop();
    await target.block();
    // E2E_KEEP_PROFILE keeps the profile (its logs, the engine's store) for a look after the run.
    if (process.env.E2E_KEEP_PROFILE) console.log(`live script profile kept at ${profile}`);
    else fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
    expect(guard.changed()).toEqual([]);
  });

  test('1. a fresh Mac: the engine starts, the consent is agreed, the setup wizard takes one LLM key, and Chat is the home as This Mac', async () => {
    test.setTimeout(240_000);
    await expect.poll(async () => (await engineOf(app()))?.state.kind, { timeout: 180_000 }).toBe('ready');
    expect(await windowPresence(app())).toEqual({ hidden: true, visible: false });
    expect(await identityOf(app())).toEqual({ mode: 'local', user: { id: 'local', name: 'This Mac' } });
    await page().reload();
    await pageReady(page());
    const consent = page().getByTestId('ai-data-consent-screen');
    await expect(consent).toBeVisible({ timeout: 60_000 });
    await expect(page().getByTestId('ai-data-consent-mac')).toBeVisible();
    await shot('01-consent');
    await page().getByTestId('ai-data-consent-agree').click();
    const wizard = page().getByTestId('onboarding-wizard');
    await expect(wizard).toBeVisible({ timeout: 30_000 });
    await expect(page().getByTestId('onboarding-mac-hint')).toBeVisible();
    await pickVendor(page(), 'OpenAI');
    await page().getByTestId('onboarding-llm-key-input').fill(KEY);
    await shot('02-wizard-key');
    await page().getByTestId('onboarding-continue').click();
    // The key is checked with one call on the vendor, then kept on this Mac; the wizard moves on.
    await expect(page().getByTestId('onboarding-zilliz-endpoint-input')).toBeVisible({ timeout: 60_000 });
    for (let i = 0; i < 3; i++) await page().getByTestId('onboarding-skip-step').click();
    await expect(wizard).toBeHidden({ timeout: 30_000 });
    await expect(page()).toHaveURL(/\/chat(\/)?$/, { timeout: 30_000 });
    await expect(page().getByTestId('generate-button')).toBeVisible({ timeout: 30_000 });
    expect(vaultNames(profile, 'llm')).toEqual(['local/openai']);
    if (!LIVE_KEYS) expect(vendor.calls.map((call) => [call.url.split('?')[0], call.authorization === `Bearer ${KEY}`])).toEqual([['/v1/models', true]]);
    // The key's vendor is on with a model chosen, and the Agent card shows the seeded default Chat agent (UA-667).
    await modelIsOn(page(), 'OPENAI');
    const picker = page().getByTestId('agent-picker-select');
    await expect(picker).toBeVisible({ timeout: 30_000 });
    await expect(picker.locator('option:checked')).toHaveText('Agent (System, Default)');
    await shot('03-chat-home');
  });

  test('2. a Chat turn as This Mac goes through the gateway with the key, and a memory is learned from it on this Mac', async () => {
    test.setTimeout(TURN_MS + 120_000);
    const all = await chatTurn(page(), 'Hello. I live in Porto.');
    const text = replyText(all);
    if (LIVE_KEYS) expect(text.trim().length).toBeGreaterThan(0);
    else expect(text).toBe('Hello from the fake.');
    chatId = await chatConversationId(page());
    await expect(page().getByText(text.trim().slice(0, 20), { exact: false }).first()).toBeVisible();
    await shot('04-chat-turn');
    expect(engineRows(profile, "select pk, account_id from items where tbl = 'Conversation'")).toContainEqual({ pk: chatId, account_id: 'local' });
    // The reply is learned from with the same key, here, as This Mac.
    await expect.poll(() => memories().length, { timeout: 90_000 }).toBeGreaterThan(0);
    expect(memories().every((row) => row.account_id === 'local')).toBe(true);
    if (!LIVE_KEYS) {
      expect(vendor.calls.every((call) => call.authorization === `Bearer ${KEY}`)).toBe(true);
      expect(vendor.calls.some((call) => call.url.startsWith('/v1/responses') || call.url.startsWith('/v1/chat/completions'))).toBe(true);
    }
    expect((await facadeCalls(app())).filter((call) => call.class === 'forward')).toEqual([]);
  });

  test('2b. with real keys: the reply came from the vendor itself', async () => {
    test.skip(!LIVE_KEYS, 'needs E2E_LIVE_KEYS ({"openai": "<key>"}): the fake vendor answered instead');
    expect(vendor.calls).toEqual([]);
    const text = engineRows(profile, `select json_extract(body, '$.text') as text from items where tbl = 'Message' and json_extract(body, '$.conversationId') = '${chatId}' and json_extract(body, '$.role') = 'assistant'`);
    expect(text).toHaveLength(1);
    expect(String(text[0].text)).not.toContain('from the fake');
  });

  test('3. a Build turn as This Mac: the sidecar runs the Codex agent through the runner, and the edit lands', async () => {
    test.setTimeout(TURN_MS + 120_000);
    await page().goto(`${APP_SCHEME_ORIGIN}/build`);
    await pageReady(page());
    await recordFrames(page());
    await startTurn(page(), bundledAgent('codex'), 'Add a line to README.md');
    await approveRun(app(), 'codex');
    const all = await turnFrames(page(), TURN_MS);
    expect(contractProblems(all)).toEqual([]);
    expect(all.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
    expect(replyText(all)).toContain('Appended the line');
    expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).toContain('Hello from the spike.');
    await expect(page().getByText('Appended the line', { exact: false }).first()).toBeVisible();
    await shot('05-build-turn');
    expect(engineRows(profile, "select count(*) as n from items where tbl = 'Conversation' and account_id = 'local'")).toEqual([{ n: 2 }]);
  });

  test('4. the internet goes: one toast and the app in grey within 5 s; back: colour, no toast', async () => {
    test.setTimeout(60_000);
    const offline = () => page().evaluate(() => document.documentElement.dataset.connectivity ?? null);
    await expect.poll(() => target.hits, { timeout: 10_000 }).toBeGreaterThan(0);
    expect(await offline()).toBeNull();
    await target.block();
    await expect.poll(offline, { timeout: 5_000 }).toBe('offline');
    await expect(page().getByText(MAC_TOAST)).toHaveCount(1, { timeout: 5_000 });
    expect(await page().evaluate(() => getComputedStyle(document.body, '::after').backdropFilter)).toBe('grayscale(1)');
    await new Promise((resolve) => setTimeout(resolve, 500));
    await shot('06-no-internet');
    await target.open();
    await expect.poll(offline, { timeout: 5_000 }).toBeNull();
    await expect(page().getByText(MAC_TOAST)).toHaveCount(0);
  });

  test('5. signing in registers this Mac and offers to attach its data; Attach syncs it to the account', async () => {
    test.setTimeout(120_000);
    mountApi(server, sync, USER);
    mountDevices();
    await testSignIn(app(), TOKEN, USER);
    await expect.poll(async () => (await identityOf(app())).mode).toBe('signedIn');
    await expect.poll(() => device, { timeout: 15_000 }).not.toBeNull();
    const dialog = page().getByTestId('attach-local-data-dialog');
    await expect(dialog).toBeVisible({ timeout: 30_000 });
    await expect(dialog).toContainText('2');
    expect((await syncStatus(app())).offer).toMatchObject({ account: { id: USER.id }, conversations: 2 });
    // Nothing of This Mac's went up with the sign-in: that is what the question is about.
    const sentUp = () => ({ chats: sync.conversations.size, messages: sync.messages.size, named: sync.pushes.filter((push) => JSON.stringify(push).includes(chatId)).length, key: sync.openVendorKey(USER.id, 'OPENAI') ?? null });
    const NOTHING = { chats: 0, messages: 0, named: 0, key: null };
    expect(sentUp()).toEqual(NOTHING);
    expect(server.requestsTo('/api/v1/devices').filter((r) => r.method === 'POST')).toHaveLength(2);
    // The offer names the key set on this Mac (I-9 rule 9): it goes to the account with the data (UA-666).
    await expect(page().getByTestId('attach-local-data-keys')).toHaveText('The key for OpenAI goes up with it.');
    expect((await syncStatus(app())).offer?.keys).toEqual([{ name: 'OpenAI', replaces: false, vendorKey: { namespace: 'llm', vendor: 'openai' } }]);
    await shot('07-attach-offer');
    // Not now, and later Sync on the Account page: the same question.
    await page().getByTestId('attach-local-data-keep').click();
    await expect(dialog).toBeHidden();
    await page().goto(ACCOUNT_PAGE);
    await page().getByTestId('mac-account-attach').click();
    await expect(page().getByTestId('attach-local-data-keys')).toHaveText('The key for OpenAI goes up with it.', { timeout: 15_000 });
    // Nor after Not now, through a run that the person asks for.
    await page().getByTestId('attach-local-data-keep').click();
    await syncNow(app(), page());
    await expect.poll(async () => (await syncStatus(app())).phase, { timeout: 30_000 }).toBe('idle');
    expect([sentUp(), vaultNames(profile, 'llm')]).toEqual([NOTHING, ['local/openai']]);
    await page().getByTestId('mac-account-attach').click();
    await expect(dialog).toBeVisible({ timeout: 15_000 });
    await page().getByTestId('attach-local-data-attach').click();
    await expect(dialog).toBeHidden({ timeout: 15_000 });
    // The key went with the sidecar's rows: the account's turns have it, This Mac keeps none.
    expect(vaultNames(profile, 'llm')).toEqual([`${USER.id}/openai`]);
    await expect.poll(() => sync.conversations.size, { timeout: 60_000 }).toBe(2);
    expect(sync.conversations.has(chatId)).toBe(true);
    // The pushed row names its space, so the cloud files the conversation under Chat, not Build.
    const pushedChat = sync.pushes.flatMap((push) => ((push as { conversations?: Record<string, unknown>[] }).conversations ?? [])).find((row) => row.id === chatId);
    expect(pushedChat).toMatchObject({ id: chatId, space: 'chat' });
    expect([...sync.messages.values()].filter((m) => m.conversationId === chatId).map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(server.requestsTo('/api/v1/sync/build').every((r) => r.headers.authorization === `Bearer ${TOKEN}`)).toBe(true);
    expect(engineRows(profile, "select distinct account_id from items where tbl = 'Conversation'")).toEqual([{ account_id: USER.id }]);
    await expect.poll(async () => (await syncStatus(app())).pendingCount, { timeout: 60_000 }).toBe(0);
    await page().goto(ACCOUNT_PAGE);
    await expect(page().getByTestId('mac-account-signed-in')).toBeVisible({ timeout: 15_000 });
    await expect(page().getByTestId('mac-account-pending')).toHaveText('0');
    await shot('08-account-synced');
  });

  test('6. the key that came with the attach goes up sealed, never in the clear, and is never typed again', async () => {
    test.setTimeout(120_000);
    // Nobody re-enters the key (UA-666): the attach moved it to the account, and the sidecar's keys-up finds it there.
    expect(vaultNames(profile, 'llm')).toEqual([`${USER.id}/openai`]);
    await syncNow(app(), page());
    await expect.poll(() => sync.openVendorKey(USER.id, 'OPENAI'), { timeout: 60_000 }).toBe(KEY);
    expect(server.requestsTo('/api/v1/store-api-key')).toHaveLength(1);
    expect(sync.plainKeys).toEqual([]);
    const row = engineRows(profile, `select json_extract(body, '$.setOn') as set_on, json_extract(body, '$.cloudUpdatedAt') as cloud_at from items where tbl = 'VendorKeys' and account_id = '${USER.id}' and pk like '%openai%'`);
    expect(row).toHaveLength(1);
    expect(row[0].set_on).toBe(os.hostname().replace(/\.local\.?$/i, ''));
    await expect.poll(() => engineRows(profile, `select json_extract(body, '$.cloudUpdatedAt') as cloud_at from items where tbl = 'VendorKeys' and account_id = '${USER.id}' and pk like '%openai%'`)[0]?.cloud_at ?? null, { timeout: 30_000 }).not.toBeNull();
    // Neither the key nor the token is anywhere in the logs or the sync bodies.
    const logs = ['runner.log', 'engine.log'].map((name) => fs.readFileSync(path.join(profile, 'logs', name), 'utf8')).join('\n');
    expect(logs).not.toContain(KEY);
    expect(JSON.stringify(sync.pushes)).not.toContain(KEY);
  });

  test('7. a Chat conversation from the cloud is pulled and continues on this Mac; the new turn syncs back', async () => {
    test.setTimeout(TURN_MS + 120_000);
    pulledId = crypto.randomUUID();
    const at = new Date().toISOString();
    sync.putConversation({ id: pulledId, title: 'From the website', space: 'chat', createdAt: at, updatedAt: at });
    const asked = crypto.randomUUID();
    sync.putMessage({ id: asked, conversationId: pulledId, role: 'user', text: 'Written on the website', createdAt: at });
    sync.putMessage({ id: crypto.randomUUID(), conversationId: pulledId, role: 'assistant', text: 'Answered on the website', previousMessageId: asked, aiVendor: 'OPENAI', createdAt: at });
    await syncNow(app(), page());
    await expect.poll(() => engineRows(profile, `select count(*) as n from items where tbl = 'Message' and json_extract(body, '$.conversationId') = '${pulledId}'`)[0].n, { timeout: 30_000 }).toBe(2);
    await page().goto(`${APP_SCHEME_ORIGIN}/chat/${pulledId}`);
    await pageReady(page());
    await expect(page().getByText('Written on the website').first()).toBeVisible({ timeout: 30_000 });
    await shot('09-pulled-chat');
    const all = await chatTurn(page(), 'Continued on the Mac.');
    if (!LIVE_KEYS) expect(replyText(all)).toBe('Hello from the fake.');
    expect(engineRows(profile, `select count(*) as n from items where tbl = 'Message' and json_extract(body, '$.conversationId') = '${pulledId}'`)).toEqual([{ n: 4 }]);
    await syncNow(app(), page());
    await expect.poll(() => [...sync.messages.values()].filter((m) => m.conversationId === pulledId).length, { timeout: 60_000 }).toBe(4);
    expect([...sync.messages.values()].some((m) => m.conversationId === pulledId && (m.text ?? m.content) === 'Continued on the Mac.')).toBe(true);
  });

  test('8. the memories learned here went up as operations, not as rows', async () => {
    test.setTimeout(120_000);
    await expect.poll(() => memories().filter((row) => row.account_id === USER.id).length, { timeout: 90_000 }).toBeGreaterThan(0);
    const ops = () => sync.pushes.flatMap((push) => ((push as { memoryOps?: Record<string, unknown>[] }).memoryOps ?? []));
    await expect.poll(async () => {
      if (!ops().some((op) => op.op === 'CREATE')) await syncNow(app(), page());
      return ops().some((op) => op.op === 'CREATE' && typeof op.text === 'string');
    }, { timeout: 90_000, intervals: [2_000] }).toBe(true);
    const created = ops().filter((op) => op.op === 'CREATE');
    if (!LIVE_KEYS) expect(created.map((op) => op.text)).toContain(MEMORY_TEXT);
    expect(created.every((op) => typeof op.id === 'string' && String(op.id).startsWith('MEMOP#') && typeof op.target === 'string')).toBe(true);
    expect(sync.pushes.some((push) => Array.isArray((push as { memories?: unknown[] }).memories))).toBe(false);
  });

  test('9. a key set on the website comes down for this Mac\'s device key and is kept in the vault', async () => {
    test.setTimeout(120_000);
    expect(device).not.toBeNull();
    cloudKeys.push({ kind: 'llm', vendor: 'CLAUDE', updatedAt: new Date().toISOString(), setOn: 'website', blob: wrapForDevice(CLOUD_KEY, device!.publicKey, USER.id, device!.id, 'llm', 'CLAUDE') });
    await syncNow(app(), page());
    await expect.poll(() => vaultNames(profile, 'llm').sort(), { timeout: 60_000 }).toEqual([`${USER.id}/anthropic`, `${USER.id}/openai`]);
    // The app has kept the key before the sidecar writes where it came from.
    await expect.poll(() => engineRows(profile, `select json_extract(body, '$.setOn') as set_on from items where tbl = 'VendorKeys' and account_id = '${USER.id}' and pk like '%anthropic%'`), { timeout: 10_000 }).toEqual([{ set_on: 'website' }]);
    const logs = ['runner.log', 'engine.log'].map((name) => fs.readFileSync(path.join(profile, 'logs', name), 'utf8')).join('\n');
    expect(logs).toContain('"event":"pulled key stored"');
    expect(logs).not.toContain(CLOUD_KEY);
    expect(JSON.stringify(sync.pushes)).not.toContain(CLOUD_KEY);
  });

  test('10. Settings › Account lists this Mac among the devices', async () => {
    test.setTimeout(60_000);
    await page().goto(`${APP_SCHEME_ORIGIN}/settings/profile/account`);
    await pageReady(page());
    await expect(page().getByTestId('devices-card')).toBeVisible({ timeout: 30_000 });
    await expect(page().getByTestId(`device-current-${device!.id}`)).toBeVisible({ timeout: 30_000 });
    await expect(page().getByTestId(`device-revoke-${device!.id}`)).toBeVisible();
    await shot('10-devices');
  });

  test('11. signing out removes the account\'s keys from this Mac and says so; the data stays', async () => {
    test.setTimeout(60_000);
    await page().goto(ACCOUNT_PAGE);
    await expect(page().getByTestId('mac-account-sign-out')).toBeVisible({ timeout: 15_000 });
    await page().getByTestId('mac-account-sign-out').click();
    const asked = await windowTitled(app(), `Sign out of ${USER.name}?`);
    // Both keys are in the cloud, the sidecar says: none has to be typed again.
    await expect(asked.getByTestId('confirm-message')).toHaveText("The account's data stays on this Mac, but the 2 keys this Mac keeps for the account are deleted from it.");
    await goOn(asked, 'Sign Out');
    await expect(page().getByText(`Your keys for ${USER.name} were removed from this Mac.`)).toBeVisible({ timeout: 15_000 });
    await shot('11-signed-out-toast');
    await expect.poll(async () => (await identityOf(app())).mode).toBe('local');
    // The attach moved This Mac's key to the account (UA-666): with the account's keys gone, none is left here.
    expect(vaultNames(profile, 'llm')).toEqual([]);
    expect(engineRows(profile, `select count(*) as n from items where tbl = 'Conversation' and account_id = '${USER.id}'`)).toEqual([{ n: 3 }]);
    const log = await launchLog(app());
    expect(log.some((line) => line.event === 'signed out' && line.keysRemoved === 2)).toBe(true);
  });

  test('12. signed in again the keys come down again; revoking this Mac on the website deletes them at the next connection', async () => {
    test.setTimeout(120_000);
    await testSignIn(app(), TOKEN, USER);
    await expect.poll(async () => (await identityOf(app())).mode).toBe('signedIn');
    await syncNow(app(), page());
    await expect.poll(() => vaultNames(profile, 'llm').sort(), { timeout: 60_000 }).toEqual([`${USER.id}/anthropic`]);
    await page().goto(`${APP_SCHEME_ORIGIN}/settings/profile/account`);
    await pageReady(page());
    await page().getByTestId(`device-revoke-${device!.id}`).click({ timeout: 30_000 });
    await page().getByTestId('device-revoke-confirm').click();
    await expect(page().getByTestId(`device-revoked-${device!.id}`)).toBeVisible({ timeout: 15_000 });
    expect(revoked).toBe(true);
    await shot('12-device-revoked');
    // The next connection (the next sign-in's registration) learns of it: the keys go, the page hears.
    await testSignIn(app(), TOKEN, USER);
    await expect(page().getByText(`This Mac was removed from ${USER.name}.`, { exact: false })).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => vaultNames(profile, 'llm'), { timeout: 15_000 }).toEqual([]);
    const log = await launchLog(app());
    expect(log.some((line) => line.event === 'device revoked: the account’s keys left this Mac')).toBe(true);
  });

  test('13. the update to the next release downloads its engine package first, checked against the feed, then the app', async () => {
    test.setTimeout(180_000);
    const engine = enginePackage(ENGINE_NEXT);
    server.publishRelease({ currentRelease: NEXT, notes: 'Faster runs.', engine: ENGINE_NEXT, engines: [engine] });
    await page().goto(`${APP_SCHEME_ORIGIN}/chat`);
    await pageReady(page());
    await bridge(page(), 'updateAction', 'check');
    await expect.poll(() => updateKind(app()), { timeout: 15_000 }).toBe('available');
    expect((await updates(app())).state).toMatchObject({ kind: 'available', currentVersion: VERSION, version: NEXT });
    await bridge(page(), 'updateAction', 'update');
    await expect.poll(() => updateKind(app()), { timeout: 120_000 }).toBe('ready');
    const root = path.join(profile, 'engine', 'packages', ENGINE_NEXT);
    expect(fs.existsSync(path.join(root, 'engine-manifest.json'))).toBe(true);
    expect(await checkTree(root, { version: ENGINE_NEXT, manifestSha256: engine.manifestSha256 })).toBeNull();
    expect(server.requestsTo('/api/v1/desktop/releases/download')).toHaveLength(1);
    expect(server.requests.filter((r) => r.path === `/api/v1/desktop/releases/${NEXT}/zip`)).toHaveLength(1);
    const log = fs.readFileSync(path.join(profile, 'logs', 'runner.log'), 'utf8');
    expect(log).toContain(`"event":"update engine download","version":"${NEXT}","engine":"${ENGINE_NEXT}"`);
    expect(log).toContain('"event":"update downloaded"');
    expect((await updates(app())).calls.quitAndInstall).toBe(0);
    // The engine this app runs is untouched: the next app's is beside it.
    expect((await engineOf(app()))?.state.kind).toBe('ready');
    await shot('13-update-ready');
    expect(await windowPresence(app())).toEqual({ hidden: true, visible: false });
  });
});
