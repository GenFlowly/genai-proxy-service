import { expect, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { LEVEL_DETAILS } from '../../src/adapters/opencode';
import { FAKE_CLI_PATH, fixturePath } from '../fake-cli/fakeCli';
import { contractJob, FakeServer } from '../fake-server/fakeServer';
import { chosenLevel, closeApp, DIALOG_MS, JOB_TEST_MS, jobEnded, launchApp, LaunchedApp, LIVE, localServerDialog, runDialog, runFoldersOf, runnerState, screenshotOnFailure, sinceClaim } from './app';

function gitRepo(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-ws-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

const SETTINGS = { agent: 'opencode', workspace: 'demo', stepName: 'Fix the build', agentName: 'Site fixer' };
const SAVED_FOR_CHAT = { level: 'edit', source: 'chat', conversationId: 'C1', projectId: 'P1', agentId: null };

/**
 * OpenCode is the fake CLI too, answering its version from the recorded fixture. Claude Code isn't
 * installed here: its check would otherwise ask the fake CLI for a sign-in these answers don't have,
 * and replay the job's fixture in the app's own folder. OpenCode's model listing answers as a failed
 * one, for the same reason: unanswered, it would replay the job's edit in the app's folder.
 */
function openCodeEnv(fixture: string, repo: string): Record<string, string> {
  return {
    GENFLOWLY_CLI_PATH_CLAUDE_CODE: path.join(os.tmpdir(), 'no-claude-code-here'),
    GENFLOWLY_CLI_PATH_OPENCODE: FAKE_CLI_PATH,
    FAKE_CLI_ANSWERS: JSON.stringify({ '--version': fixturePath('opencode', 'version'), models: fixturePath('opencode', 'not-installed') }),
    FAKE_CLI_FIXTURE: fixturePath('opencode', fixture),
    GENFLOWLY_TEST_FOLDER: repo,
  };
}

test.describe('OpenCode jobs, CI mode', () => {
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
    await closeApp(launched?.app);
    launched = undefined;
    await server.stop();
    fs.rmSync(repo, { recursive: true, force: true });
  });

  test('a step using OpenCode runs end to end: the run dialog offers all three levels in its own words, the edit, events and result arrive', async () => {
    test.setTimeout(JOB_TEST_MS);
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_opencode', prompt: 'Add a line to README.md, then run git status.', preferences: { ...SAVED_FOR_CHAT, level: null, source: 'none' } }, SETTINGS));
    launched = await launchApp({ startUrl: `${server.url}/`, env: openCodeEnv('edit-files', repo) });

    const dialog = await runDialog(launched.app, job, 'Run OpenCode?');
    await expect(dialog.getByText('OpenCode', { exact: true })).toBeVisible();
    await expect(dialog.locator('input[name=level]')).toHaveCount(3);
    await expect(dialog.locator('input[name=level][value=read]')).toBeChecked();
    await dialog.locator('input[name=level][value=edit]').check();
    for (const detail of Object.values(LEVEL_DETAILS)) await expect(dialog.getByText(detail, { exact: true })).toBeVisible();
    await expect(dialog.locator('p.note')).toHaveCount(0);
    if (process.env.E2E_SHOT_DIR) await dialog.screenshot({ path: path.join(process.env.E2E_SHOT_DIR, 'opencode-run-dialog.png') });
    await dialog.locator('input[name=remember][value=run]').check();
    await dialog.getByRole('button', { name: 'Run' }).click();

    await jobEnded(job, 'finished', Date.now());
    expect(job.start).toMatchObject({ folder: repo, agentVersion: '2.5.1', level: 'edit' });
    // The first message is the context line: recall is on by default (UA-477).
    expect(job.events.map((e) => e.type)).toEqual(['message', 'message', 'command', 'file_read', 'file_edit', 'command', 'command', 'file_read', 'message', 'usage', 'final']);
    expect(job.events[0].text).toContain('search past work with search_memory');
    expect(job.events.filter((e) => e.type === 'command').map((e) => e.status)).toEqual(['refused', 'refused', 'refused']);
    expect(job.events.find((e) => e.type === 'file_edit')).toMatchObject({ path: 'README.md' });
    expect(job.result).toMatchObject({ exitStatus: 0, filesChanged: [{ path: 'README.md', added: 2, removed: 0 }] });
    expect(job.result!.diff).toContain('+Hello from the spike.');
    expect(runFoldersOf(launched)).toEqual([]);
  });

  test('a saved "Edit files and run commands" runs OpenCode at that level: its commands run, and nothing is capped', async () => {
    test.setTimeout(JOB_TEST_MS);
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_opencode_commands', preferences: { ...SAVED_FOR_CHAT, level: 'edit_and_run' } }, SETTINGS));
    launched = await launchApp({ startUrl: `${server.url}/`, env: openCodeEnv('happy-path', repo), profileFiles: chosenLevel(repo, 'edit_and_run') });
    await jobEnded(job, 'finished');
    expect(job.start).toMatchObject({ level: 'edit_and_run', approval: { source: 'chat' } });
    expect(job.start!.approval).not.toHaveProperty('cappedFrom');
    expect(job.events.filter((e) => e.type === 'command').map((e) => e.status)).toEqual(['started', 'finished']);
    expect(job.result).toMatchObject({ exitStatus: 0, filesChanged: [{ path: 'README.md', added: 1, removed: 0 }] });
    expect(runFoldersOf(launched)).toEqual([]);
  });

  test("the same MCP servers as Claude Code's, with no setup: a connector's call goes through the bridge, a local server's runs with its secret", async () => {
    test.setTimeout(JOB_TEST_MS);
    const secret = ['tok', 'E2E', 'opencode', String(Date.now())].join('_');
    const job = server.queueJob(contractJob({
      jobId: 'job_e2e_opencode_mcp',
      preferences: { ...SAVED_FOR_CHAT, level: 'read', mcpServers: [
        { kind: 'connector', id: 'mcp-github', name: 'GitHub' },
        { kind: 'local', id: 'lms_fake', name: 'Fake local', command: process.execPath, args: [path.join(__dirname, '../fake-mcp/server.js')], secretNames: ['FAKE_TOKEN'] },
      ] },
    }, SETTINGS));
    // The servers were ticked on this Mac before, for this chat (UA-689).
    launched = await launchApp({ startUrl: `${server.url}/`, env: {
      ...openCodeEnv('mcp', repo),
      GENFLOWLY_TEST_SECRETS: JSON.stringify({ 'lms_fake/FAKE_TOKEN': secret }),
    }, profileFiles: chosenLevel(repo, 'read', ['connector:mcp-github', 'local:lms_fake']) });
    await (await localServerDialog(launched.app, 'Fake local', await sinceClaim(job, DIALOG_MS))).getByRole('button', { name: 'Allow once' }).click();
    await jobEnded(job, 'finished');

    expect(job.mcpCalls).toEqual([{ connector: 'mcp-github', tool: 'search_code', arguments: { q: 'agentPath' } }]);
    expect(job.events.filter((e) => e.type === 'tool')).toEqual([expect.objectContaining({
      tool: 'mcp__fake-local__secret_present', server: 'fake-local', status: 'used', text: `FAKE_TOKEN is set (${secret.length} characters)`,
    })]);
    expect(runFoldersOf(launched)).toEqual([]);
    const logs = fs.readFileSync(path.join((await runnerState(launched.app)).logs, 'runner.log'), 'utf8');
    expect(`${logs}${JSON.stringify(job.events)}${JSON.stringify(server.requests)}`).not.toContain(secret);
  });
});
