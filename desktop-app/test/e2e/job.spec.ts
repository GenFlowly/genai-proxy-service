import { expect, test } from '@playwright/test';
import type { ElectronApplication, Page } from 'playwright';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fixturePath } from '../fake-cli/fakeCli';
import { contractJob, FakeServer } from '../fake-server/fakeServer';
import { launchApp, LaunchedApp, LIVE, runnerState, screenshotOnFailure } from './app';

interface JobProbe {
  __unbiaseRunner?: { job(): string | null; workspaces(): { name: string; folder: string }[] };
}

function gitRepo(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-ws-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

/** Whether a process started with this text in its arguments is still running. */
function processRunning(marker: string): boolean {
  try {
    return execFileSync('pgrep', ['-f', marker]).toString().trim() !== '';
  } catch {
    return false;
  }
}

function runningJob(app: ElectronApplication): Promise<string | null> {
  return app.evaluate(() => (globalThis as unknown as JobProbe).__unbiaseRunner!.job());
}

async function windowTitled(app: ElectronApplication, title: string): Promise<Page> {
  let found: Page | undefined;
  await expect.poll(async () => {
    for (const page of app.windows()) if ((await page.title().catch(() => '')) === title) found = page;
    return !!found;
  }, { timeout: 15_000 }).toBe(true);
  return found!;
}

/** Screenshots for the issue, when E2E_SHOT_DIR names a folder. */
async function keepScreenshot(page: Page, name: string): Promise<void> {
  if (process.env.E2E_SHOT_DIR) await page.screenshot({ path: path.join(process.env.E2E_SHOT_DIR, `${name}.png`) });
}

const ASKING = { level: null, source: 'none', conversationId: 'C1', projectId: 'P1', agentId: null };
const SAVED_FOR_CHAT = { level: 'edit', source: 'chat', conversationId: 'C1', projectId: 'P1', agentId: null };
const SETTINGS = { agent: 'claude-code', workspace: 'demo', stepName: 'Fix the build', agentName: 'Site fixer' };

test.describe('Coding jobs, CI mode', () => {
  test.skip(LIVE, 'CI mode only');

  let server: FakeServer;
  let launched: LaunchedApp | undefined;
  let repo: string;

  test.beforeEach(async () => {
    server = await new FakeServer().start();
    repo = gitRepo();
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await launched?.app.close();
    launched = undefined;
    await server.stop();
    fs.rmSync(repo, { recursive: true, force: true });
  });

  function launch(fixture: string): Promise<LaunchedApp> {
    return launchApp({ startUrl: `${server.url}/`, env: { FAKE_CLI_FIXTURE: fixturePath('claude-code', fixture), GENFLOWLY_TEST_FOLDER: repo } });
  }

  test('a job runs end to end: folder, run dialog, the edit, events and result; the next run in the chat asks nothing', async () => {
    test.setTimeout(90_000);
    const first = server.queueJob(contractJob({ jobId: 'job_e2e_1', prompt: 'Add a line to README.md.', preferences: ASKING }, SETTINGS));
    launched = await launch('edit-files');

    const dialog = await windowTitled(launched.app, 'Run Claude Code?');
    await expect(dialog.getByText('Site fixer')).toBeVisible();
    await expect(dialog.getByText('Fix the build')).toBeVisible();
    await expect(dialog.getByText(repo)).toBeVisible();
    await expect(dialog.getByText('Add a line to README.md.')).toBeVisible();
    await expect(dialog.locator('input[name=level][value=edit]')).toBeChecked();
    await expect(dialog.locator('input[name=remember][value=chat]')).toBeChecked();
    await expect(dialog.locator('input[name=level]')).toHaveCount(3);
    await keepScreenshot(dialog, 'run-dialog');
    await dialog.getByRole('button', { name: 'Run' }).click();

    await expect.poll(() => first.status, { timeout: 20_000 }).toBe('finished');
    expect(first.events.map((e) => e.seq)).toEqual(first.events.map((_, i) => i + 1));
    expect(first.events.map((e) => e.type)).toEqual(expect.arrayContaining(['message', 'file_edit', 'usage', 'final']));
    expect(first.result).toMatchObject({
      exitStatus: 0, diffTruncated: false,
      filesChanged: [{ path: 'README.md', added: 1, removed: 0 }],
      git: { repo: true, branch: 'main', dirtyBefore: false, dirtyAfter: true },
    });
    expect(first.result!.diff).toContain('+Hello from the spike.');
    expect(first.start).toMatchObject({ folder: repo, agentVersion: '2.1.309', level: 'edit', approval: { source: 'dialog', remember: 'chat' } });
    expect(String(first.result!.finalAnswer).length).toBeGreaterThan(0);
    expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).toContain('Hello from the spike.');
    expect(server.savedPreferences()).toEqual([{ scope: 'chat', id: 'C1', level: 'edit' }]);
    expect(await launched.app.evaluate(() => (globalThis as unknown as JobProbe).__unbiaseRunner!.workspaces())).toEqual([{ name: 'demo', folder: repo }]);
    await expect.poll(async () => (await runnerState(launched!.app)).kind).toBe('connected');

    const second = server.queueJob(contractJob({ jobId: 'job_e2e_2', prompt: 'Add another line.', preferences: SAVED_FOR_CHAT }, SETTINGS));
    await expect.poll(() => second.status, { timeout: 20_000 }).toBe('finished');
    expect(launched.app.windows().length).toBe(1);
    const log = fs.readFileSync(path.join((await runnerState(launched.app)).logs, 'runner.log'), 'utf8');
    expect(log.match(/workspace folder chosen/g)).toHaveLength(1);
  });

  test('cancelling the run dialog fails the job with "run not approved", and nothing runs', async () => {
    test.setTimeout(60_000);
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_cancel', preferences: ASKING }, SETTINGS));
    launched = await launch('edit-files');
    const dialog = await windowTitled(launched.app, 'Run Claude Code?');
    await dialog.getByRole('link', { name: 'Cancel' }).click();
    await expect.poll(() => job.status, { timeout: 10_000 }).toBe('failed');
    expect(job.failure).toEqual({ code: 'CODING_AGENT_NOT_APPROVED', params: {} });
    expect(job.events).toEqual([]);
    expect(fs.readFileSync(path.join(repo, 'README.md'), 'utf8')).toBe('# Demo\n');
  });

  test('Stop from the server ends the CLI within about 2 s, and the job reads stopped', async () => {
    test.setTimeout(60_000);
    const marker = `stop-marker-${Date.now()}`;
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_stop', prompt: marker, preferences: SAVED_FOR_CHAT }, SETTINGS));
    launched = await launch('stopped');
    await expect.poll(() => job.events.map((e) => `${e.type}:${e.status}`), { timeout: 15_000 }).toEqual(['command:started']);
    expect((await runnerState(launched.app)).label).toBe('Running "Fix the build" in Claude Code');
    expect(processRunning(marker)).toBe(true);
    const asked = Date.now();
    server.stopJob('job_e2e_stop');
    await expect.poll(() => runningJob(launched!.app), { timeout: 5_000, intervals: [100] }).toBeNull();
    const took = Date.now() - asked;
    expect(took).toBeLessThan(3_000);
    expect(processRunning(marker)).toBe(false);
    expect(job.status).toBe('stopped');
    expect(job.result).toBeUndefined();
    expect(job.failure).toBeUndefined();
    await expect.poll(async () => (await runnerState(launched!.app)).kind).toBe('connected');
    test.info().annotations.push({ type: 'stop', description: `${took} ms from Stop to the CLI ending` });
  });

  test('quitting the app mid-job ends the CLI and reports the job as stopped', async () => {
    test.setTimeout(60_000);
    const marker = `quit-marker-${Date.now()}`;
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_quit', prompt: marker, preferences: SAVED_FOR_CHAT }, SETTINGS));
    launched = await launch('stopped');
    await expect.poll(() => job.events.map((e) => `${e.type}:${e.status}`), { timeout: 15_000 }).toEqual(['command:started']);
    expect(processRunning(marker)).toBe(true);
    await launched.app.close();
    launched = undefined;
    expect(job.status).toBe('failed');
    expect(job.failure).toEqual({ code: 'CODING_AGENT_STOPPED', params: {} });
    expect(processRunning(marker)).toBe(false);
  });

  test('the Workspaces window lists folders and forgets one', async () => {
    test.setTimeout(60_000);
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_ws', preferences: SAVED_FOR_CHAT }, SETTINGS));
    launched = await launch('edit-files');
    await expect.poll(() => job.status, { timeout: 20_000 }).toBe('finished');
    await launched.app.evaluate(() => (globalThis as unknown as { __unbiaseRunner: { openWorkspaces(): void } }).__unbiaseRunner.openWorkspaces());
    const window = await windowTitled(launched.app, 'Workspaces');
    await expect(window.getByText('demo', { exact: true })).toBeVisible();
    await expect(window.getByText(repo)).toBeVisible();
    await keepScreenshot(window, 'workspaces');
    await window.getByRole('link', { name: 'Forget' }).click();
    await expect(window.getByText(/No folders yet/)).toBeVisible();
    expect(await launched.app.evaluate(() => (globalThis as unknown as JobProbe).__unbiaseRunner!.workspaces())).toEqual([]);
  });
});
