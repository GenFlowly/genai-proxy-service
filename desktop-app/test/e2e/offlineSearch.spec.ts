import { expect, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { closeApp, launchApp, LaunchedApp, LIVE, screenshot, screenshotOnFailure, screenshotsDir } from './app';
import {
  approveRun, bundledAgent, conversationIdOf, facadeJson, fakeCliEnv, hasWebBuild, identityOf, pageReady, pastFirstRun, recordFrames, startTurn, suiteEngineEnv, turnFrames,
  UNREACHABLE_API, WEB_BUILD, WEB_BUILD_HELP, WITH_ENGINE,
} from './webBuild';

/*
 * Search on a Mac that nobody signed in on, with the network gone: the index, the words and the
 * vectors are all the sidecar's own. By words needs no model. By meaning needs the bundled
 * embedding model: E2E_MODELS names a folder that has it, since a checkout holds its manifest only.
 */

const MODELS = process.env.E2E_MODELS;
const PROMPT = 'How does a kingfisher catch its food?';
const BY_MEANING = 'bird that hunts fish';

interface Found { results: { type: string; key: string; match: string }[]; mode: string }

function gitRepo(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-ws-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

test.describe('Search as This Mac with the network gone, CI mode', () => {
  test.describe.configure({ mode: 'serial' });
  test.skip(LIVE || !WITH_ENGINE, 'CI mode with E2E_ENGINE=1 only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let profile: string;
  let repo: string;
  let launched: LaunchedApp | undefined;
  let conversationId = '';
  let instructionId = '';

  test.beforeAll(() => {
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-offline-search-'));
    repo = gitRepo();
    if (MODELS) fs.cpSync(MODELS, path.join(profile, 'models'), { recursive: true });
  });

  test.beforeEach(async () => {
    test.setTimeout(300_000);
    launched = await launchApp({
      userDataDir: profile,
      env: { GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: UNREACHABLE_API, GENFLOWLY_TEST_FOLDER: repo, ...fakeCliEnv('codex', 'happy-path'), ...suiteEngineEnv() },
    });
    await launched.app.evaluate(({ session }) => session.defaultSession.enableNetworkEmulation({ offline: true }));
    await pageReady(launched.window);
    await pastFirstRun(launched.app, launched.window);
    expect((await identityOf(launched.app)).mode).toBe('local');
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
  });

  test.afterAll(() => {
    fs.rmSync(profile, { recursive: true, force: true });
    fs.rmSync(repo, { recursive: true, force: true });
  });

  const chats = async (query: string) => (await facadeJson<Found>(launched!.app, 'GET', `/api/v1/search?space=build&types=conversation&q=${encodeURIComponent(query)}`)).body;
  const instructions = async (query: string) =>
    (await facadeJson<{ instructions: { id?: string; instructionId?: string }[] }>(launched!.app, 'GET', `/api/v1/instructions/search?q=${encodeURIComponent(query)}`))
      .body.instructions.map((found) => found.instructionId ?? found.id);

  /** The Build page's own search box, and the chat it lists. */
  async function searchOnThePage(query: string, picture: string): Promise<void> {
    const { app, window } = launched!;
    await window.goto(`${APP_SCHEME_ORIGIN}/build`);
    await pageReady(window);
    const box = window.getByRole('searchbox', { name: 'Search chats' });
    await box.fill(query);
    await box.press('Enter');
    // A result's button reads the title and then the snippet; the chat list's own row has the title alone.
    await expect(window.getByRole('button', { name: `${PROMPT} User: ${PROMPT}` })).toBeVisible({ timeout: 30_000 });
    await screenshot(app, path.join(screenshotsDir(test.info()), picture));
  }

  test('a chat and an instruction made offline are found by their words', async () => {
    const { app, window } = launched!;
    await window.goto(`${APP_SCHEME_ORIGIN}/build`);
    await pageReady(window);
    await recordFrames(window);
    await startTurn(window, bundledAgent('codex'), PROMPT);
    await approveRun(app, 'codex');
    expect((await turnFrames(window, 90_000)).at(-1)).toMatchObject({ t: 'done', status: 'ok' });
    conversationId = await conversationIdOf(window);

    const draft = await facadeJson<{ id: string }>(app, 'POST', '/api/v1/instruction/draft', { name: 'Tax helper', blocks: [{ type: 'text', text: 'Explain income tax returns in plain language.' }] });
    instructionId = draft.body.id;
    const { body } = await facadeJson<{ draft: { rev: number } }>(app, 'GET', `/api/v1/versioning/instructions/${instructionId}/draft`);
    expect((await facadeJson(app, 'POST', `/api/v1/versioning/instructions/${instructionId}/commit`, { rev: body.draft.rev })).status).toBe(200);

    await expect.poll(async () => (await chats('kingfisher')).results.map((found) => found.key), { timeout: 60_000 }).toEqual([conversationId]);
    await expect.poll(() => instructions('income tax'), { timeout: 60_000 }).toContain(instructionId);
    expect((await chats('submarine')).results.filter((found) => found.match === 'keyword')).toEqual([]);
    await searchOnThePage('kingfisher', '50-offline-search-words.png');
  });

  test('after a relaunch they are still found by their words', async () => {
    expect((await chats('kingfisher')).results.map((found) => found.key)).toEqual([conversationId]);
    expect(await instructions('income tax')).toContain(instructionId);
  });

  test('they are found by their meaning, with no word in common', async () => {
    test.skip(!MODELS, 'set E2E_MODELS to a folder with the embedding model');
    await expect.poll(async () => (await chats(BY_MEANING)).results.map((found) => [found.key, found.match]), { timeout: 180_000, intervals: [2_000] }).toEqual([[conversationId, 'semantic']]);
    await expect.poll(() => instructions('money owed to the government every year'), { timeout: 60_000 }).toContain(instructionId);
    await searchOnThePage(BY_MEANING, '51-offline-search-meaning.png');
  });
});
