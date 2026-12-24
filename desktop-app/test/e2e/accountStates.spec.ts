import { expect, test } from '@playwright/test';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { HOST_TOKEN_MARKER } from '../../src/facade/types';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { closeApp, launchApp, LaunchedApp, LIVE, screenshot, screenshotOnFailure, screenshotsDir } from './app';
import { facadeCalls, hasWebBuild, identityOf, pageReady, UNREACHABLE_API, WEB_BUILD, WEB_BUILD_HELP } from './webBuild';

/*
 * What still needs an account on this Mac (I-9 rule 39, UA-623), CI mode: the real Mac web build
 * as This Mac with our API unreachable. Chat is the home, with its composer and no sign-in panel;
 * only the features that involve another person or the account itself keep an account state:
 * Share (and the people search behind it), Shared with me, the Library, developer API keys and
 * deleting the account. Hidden throughout.
 */

const AUTH = { Authorization: `Bearer ${HOST_TOKEN_MARKER}` };
const SIGN_IN_HINT = /Sign in to use/;

test.describe('Account states as This Mac (UA-623), CI mode', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(LIVE, 'CI mode only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let profile: string;
  let launched: LaunchedApp | undefined;
  let instructionId = '';

  test.beforeAll(() => {
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-account-states-'));
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
  });

  test.afterAll(async () => {
    await closeApp(launched?.app);
    launched = undefined;
    fs.rmSync(profile, { recursive: true, force: true });
  });

  async function app(): Promise<LaunchedApp> {
    if (!launched) {
      launched = await launchApp({ userDataDir: profile, env: { GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: UNREACHABLE_API } });
      await pageReady(launched.window);
    }
    return launched;
  }

  async function open(pagePath: string): Promise<LaunchedApp> {
    const opened = await app();
    await opened.window.goto(`${APP_SCHEME_ORIGIN}${pagePath}`);
    await pageReady(opened.window);
    return opened;
  }

  test('Chat is the home as This Mac, with its composer and no sign-in panel', async () => {
    const { app: electronApp, window } = await app();
    expect(await identityOf(electronApp)).toEqual({ mode: 'local', user: { id: 'local', name: 'This Mac' } });
    await expect(window).toHaveURL(/\/chat(\/)?$/, { timeout: 30_000 });
    await expect(window.getByTestId('generate-button')).toBeVisible({ timeout: 30_000 });
    await expect(window.getByTestId('conversation-chat-needs-account')).toHaveCount(0);
    await expect(window.getByTestId('chat-needs-account')).toHaveCount(0);
    await screenshot(electronApp, path.join(screenshotsDir(test.info()), '40-account-states-chat-home.png'));
  });

  test('Share: an instruction of yours says sharing needs the account, and no Manage sharing (nor people search) is offered', async () => {
    const { app: electronApp, window } = await app();
    const made = await window.evaluate(async (auth) => {
      const api = async (method: string, apiPath: string, body?: unknown) => {
        const r = await fetch(`/api/v1${apiPath}`, { method, headers: { 'content-type': 'application/json', ...auth }, ...(body !== undefined && { body: JSON.stringify(body) }) });
        const text = await r.text();
        return { status: r.status, body: text ? JSON.parse(text) : null };
      };
      const draft = await api('POST', '/instruction/draft', { name: 'Reviewer', blocks: [{ type: 'text', text: 'Review carefully.' }] });
      const current = await api('GET', `/versioning/instructions/${draft.body.id}/draft`);
      const commit = await api('POST', `/versioning/instructions/${draft.body.id}/commit`, { rev: current.body.draft.rev });
      return { id: draft.body.id as string, statuses: [draft.status, current.status, commit.status] };
    }, AUTH);
    expect(made.statuses).toEqual([200, 200, 200]);
    instructionId = made.id;

    await open(`/instructions/${encodeURIComponent(instructionId)}`);
    await expect(window.getByTestId('instruction-sharing-hint')).toContainText(SIGN_IN_HINT, { timeout: 30_000 });
    await expect(window.getByTestId('instruction-manage-sharing')).toHaveCount(0);
    await screenshot(electronApp, path.join(screenshotsDir(test.info()), '41-account-states-share.png'));
    const calls = await facadeCalls(electronApp);
    expect(calls.filter((call) => /\/users?\/search|\/shared-users|\/share\b/.test(call.path))).toEqual([]);
  });

  test('Shared with me says it needs the account, with Sign in', async () => {
    const { app: electronApp, window } = await open(`/instructions/${encodeURIComponent(instructionId)}`);
    await window.getByTestId('parts-row-shared').click();
    await expect(window.getByTestId('instructions-account-hint')).toContainText(SIGN_IN_HINT, { timeout: 30_000 });
    await expect(window.getByTestId('instructions-account-hint-sign-in')).toBeVisible();
    await screenshot(electronApp, path.join(screenshotsDir(test.info()), '42-account-states-shared-with-me.png'));
  });

  test('the Library says it needs the account, with Sign in', async () => {
    const { app: electronApp, window } = await open('/instructions/parts/library');
    await expect(window.getByTestId('instructions-account-hint')).toContainText(SIGN_IN_HINT, { timeout: 30_000 });
    await expect(window.getByTestId('instructions-account-hint-sign-in')).toBeVisible();
    await expect(window.getByTestId('library-search')).toHaveCount(0);
    await screenshot(electronApp, path.join(screenshotsDir(test.info()), '43-account-states-library.png'));
  });

  test('developer API keys say they need the account, and none are asked for', async () => {
    const { app: electronApp, window } = await open('/settings/developer');
    await expect(window.getByTestId('developer-account-hint')).toContainText('Sign in to use developer API keys.', { timeout: 30_000 });
    await expect(window.getByTestId('create-api-key')).toHaveCount(0);
    await screenshot(electronApp, path.join(screenshotsDir(test.info()), '44-account-states-developer-keys.png'));
    expect((await facadeCalls(electronApp)).filter((call) => call.path.includes('developer'))).toEqual([]);
  });

  test("deleting the account says it needs the account; this Mac's own data can still be deleted", async () => {
    const { app: electronApp, window } = await open('/settings/profile/delete');
    await expect(window.getByTestId('delete-account-hint')).toContainText('Sign in to use account deletion.', { timeout: 30_000 });
    await expect(window.getByTestId('delete-account-button')).toHaveCount(0);
    await expect(window.getByTestId('delete-facts-button')).toBeVisible();
    await screenshot(electronApp, path.join(screenshotsDir(test.info()), '45-account-states-delete-account.png'));
  });
});
