import { expect, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { FAKE_CLI_PATH, fixturePath } from '../fake-cli/fakeCli';
import { contractJob, FakeServer } from '../fake-server/fakeServer';
import { launchApp, LaunchedApp, LIVE, runnerState, screenshotOnFailure, windowTitled } from './app';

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
const SAVED_FOR_CHAT = { level: 'edit_and_run', source: 'chat', conversationId: 'C1', projectId: 'P1', agentId: null };

/**
 * OpenCode is the fake CLI too, answering its version from the recorded fixture. Claude Code isn't
 * installed here: its check would otherwise ask the fake CLI for a sign-in these answers don't have,
 * and replay the job's fixture in the app's own folder.
 */
function openCodeEnv(fixture: string, repo: string): Record<string, string> {
  return {
    GENFLOWLY_CLI_PATH_CLAUDE_CODE: path.join(os.tmpdir(), 'no-claude-code-here'),
    GENFLOWLY_CLI_PATH_OPENCODE: FAKE_CLI_PATH,
    FAKE_CLI_ANSWERS: JSON.stringify({ '--version': fixturePath('opencode', 'version') }),
    FAKE_CLI_FIXTURE: fixturePath('opencode', fixture),
    GENFLOWLY_TEST_FOLDER: repo,
  };
}

const runFolders = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('unbiase-opencode-') || name.startsWith('unbiase-mcp-'));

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
    await launched?.app.close();
    launched = undefined;
    await server.stop();
    fs.rmSync(repo, { recursive: true, force: true });
  });

  test('a step using OpenCode runs end to end: the run dialog names it, its command runs in the sandbox, events and result arrive', async () => {
    test.setTimeout(90_000);
    const before = runFolders();
    const job = server.queueJob(contractJob({ jobId: 'job_e2e_opencode', prompt: 'Add a line to README.md, then run git status.', preferences: { ...SAVED_FOR_CHAT, level: null, source: 'none' } }, SETTINGS));
    launched = await launchApp({ startUrl: `${server.url}/`, env: openCodeEnv('happy-path', repo) });

    const dialog = await windowTitled(launched.app, 'Run OpenCode?');
    await expect(dialog.getByText('OpenCode', { exact: true })).toBeVisible();
    await dialog.locator('input[name=level][value=edit_and_run]').check();
    await dialog.getByRole('button', { name: 'Run' }).click();

    await expect.poll(() => job.status, { timeout: 30_000 }).toBe('finished');
    expect(job.start).toMatchObject({ folder: repo, agentVersion: '2.5.1', level: 'edit_and_run' });
    expect(job.events.map((e) => e.type)).toEqual(['message', 'file_read', 'file_edit', 'command', 'command', 'message', 'usage', 'final']);
    expect(job.events.filter((e) => e.type === 'command')).toEqual([
      expect.objectContaining({ status: 'started', command: 'git status' }),
      expect.objectContaining({ status: 'finished', command: 'git status', exitCode: 0 }),
    ]);
    expect(job.events.find((e) => e.type === 'file_edit')).toMatchObject({ path: 'README.md' });
    expect(job.result).toMatchObject({ exitStatus: 0, filesChanged: [{ path: 'README.md', added: 1, removed: 0 }] });
    expect(job.result!.diff).toContain('+Hello from the spike.');
    expect(String(job.result!.finalAnswer)).toMatch(/^Done\./);
    expect(runFolders()).toEqual(before);
  });

  test("the same MCP servers as Claude Code's, with no setup: a connector's call goes through the bridge, a local server's runs with its secret", async () => {
    test.setTimeout(60_000);
    const secret = ['tok', 'E2E', 'opencode', String(Date.now())].join('_');
    const before = runFolders();
    const job = server.queueJob(contractJob({
      jobId: 'job_e2e_opencode_mcp',
      preferences: { ...SAVED_FOR_CHAT, level: 'read', mcpServers: [
        { kind: 'connector', id: 'mcp-github', name: 'GitHub' },
        { kind: 'local', id: 'lms_fake', name: 'Fake local', command: process.execPath, args: [path.join(__dirname, '../fake-mcp/server.js')], secretNames: ['FAKE_TOKEN'] },
      ] },
    }, SETTINGS));
    launched = await launchApp({ startUrl: `${server.url}/`, env: {
      ...openCodeEnv('mcp', repo),
      GENFLOWLY_TEST_SECRETS: JSON.stringify({ 'lms_fake/FAKE_TOKEN': secret }),
    } });
    await expect.poll(() => job.status, { timeout: 30_000 }).toBe('finished');

    expect(job.mcpCalls).toEqual([{ connector: 'mcp-github', tool: 'search_code', arguments: { q: 'agentPath' } }]);
    expect(job.events.filter((e) => e.type === 'tool')).toEqual([expect.objectContaining({
      tool: 'mcp__fake-local__secret_present', server: 'fake-local', status: 'used', text: `FAKE_TOKEN is set (${secret.length} characters)`,
    })]);
    expect(runFolders()).toEqual(before);
    const logs = fs.readFileSync(path.join((await runnerState(launched.app)).logs, 'runner.log'), 'utf8');
    expect(`${logs}${JSON.stringify(job.events)}${JSON.stringify(server.requests)}`).not.toContain(secret);
  });
});
