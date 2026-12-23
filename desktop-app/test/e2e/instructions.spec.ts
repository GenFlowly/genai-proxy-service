import { expect, test } from '@playwright/test';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { HOST_TOKEN_MARKER } from '../../src/facade/types';
import { BuildStore } from '../../src/store/buildStore';
import { vendorGuard, VendorGuard } from '../security/vendorGuard';
import { closeApp, launchApp, LaunchedApp, LIVE, screenshotOnFailure } from './app';
import { approveRun, bundledAgent, FakeAgent, fakeCliEnv, hasWebBuild, pageReady, rows, UNREACHABLE_API, WEB_BUILD, WEB_BUILD_HELP } from './webBuild';

/*
 * A Build turn with an instruction picked (UA-547), CI mode: the real Mac web build on the app
 * scheme, our API unreachable, the coding CLI the fake one, which records the command line and
 * the appended system prompt it was started with. The turn is sent as the composer sends it, with
 * prompt.instructionId and instructionVersion. Every launch is hidden.
 */

const TURN_MS = 90_000;
const INSTRUCTION_ID = '8b3e4d5c-6f7a-4b82-8c3d-4e5f6a7b8c9d';
const RENDERED = 'You review code for an early-stage VC.\n\nCite the file and line for every claim. MARKER-UA-547';
const AUTH = { Authorization: `Bearer ${HOST_TOKEN_MARKER}` };

function gitRepo(): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-ws-')));
  const git = (...args: string[]) => execFileSync('git', args, { cwd: folder });
  git('init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'init');
  return folder;
}

/** The instruction as This Mac keeps it: v2 committed, its text rendered on the row, v1 in its history. */
function seedInstruction(profile: string): void {
  const store = new BuildStore(path.join(profile, 'agent-data', 'index.sqlite'));
  try {
    store.putInstruction('local', {
      id: INSTRUCTION_ID, origin: 'local',
      snapshot: { id: INSTRUCTION_ID, version: 2, name: 'VC code review', instruction: RENDERED, blocks: [{ type: 'text', text: RENDERED }], parts: [], role: 'OWNER' },
    });
    store.addInstructionVersion('local', INSTRUCTION_ID, { snapshot: { name: 'VC code review', instruction: 'The first text.', blocks: [] }, reason: 'CREATED' });
    store.addInstructionVersion('local', INSTRUCTION_ID, { snapshot: { name: 'VC code review', instruction: RENDERED, blocks: [] }, reason: 'COMMITTED' });
  } finally {
    store.close();
  }
}

/** What the fake CLI recorded for its job run: the start that was given the prompt, not a version or sign-in check. */
function jobRunInput(file: string, prompt: string): { argv: string[]; appendSystemPrompt: string | null } {
  const starts = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { argv: string[]; appendSystemPrompt: string | null });
  const found = starts.filter((start) => start.argv.includes(prompt));
  expect(found).toHaveLength(1);
  return found[0];
}

/** The instruction text the CLI was given: Codex's developer_instructions, Claude Code's appended system prompt. */
function givenInstructions(agent: FakeAgent, input: { argv: string[]; appendSystemPrompt: string | null }): string {
  if (agent === 'claude-code') return input.appendSystemPrompt ?? '';
  const setting = input.argv.find((arg) => arg.startsWith('developer_instructions='));
  return setting ? (JSON.parse(setting.slice('developer_instructions='.length)) as string) : '';
}

test.describe('A Build turn with an instruction picked (UA-547), CI mode', () => {
  test.skip(LIVE, 'CI mode only');
  test.skip(!hasWebBuild(), WEB_BUILD_HELP);

  let guard: VendorGuard;
  let launched: LaunchedApp | undefined;
  const cleanups: string[] = [];

  test.beforeAll(() => {
    guard = vendorGuard();
  });

  test.afterEach(async ({}, testInfo) => {
    await screenshotOnFailure(launched?.window, testInfo);
    await closeApp(launched?.app);
    launched = undefined;
    for (const dir of cleanups.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  test.afterAll(() => {
    expect(guard.changed()).toEqual([]);
  });

  for (const agent of ['codex', 'claude-code'] as const) {
    test(`${agent} is handed the instruction's rendered text ahead of the context pack; the message, the job record and the Usage card name it`, async () => {
      test.setTimeout(TURN_MS + 60_000);
      const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-instructions-'));
      const repo = gitRepo();
      const record = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-cli-input-')), 'starts.jsonl');
      cleanups.push(profile, repo, path.dirname(record));
      seedInstruction(profile);
      launched = await launchApp({
        userDataDir: profile,
        env: { GENFLOWLY_WEB_BUILD_DIR: WEB_BUILD, GENFLOWLY_API_ORIGIN: UNREACHABLE_API, GENFLOWLY_TEST_FOLDER: repo, ...fakeCliEnv(agent, 'happy-path'), FAKE_CLI_RECORD_INPUT: record },
      });
      const { app, window } = launched;
      await pageReady(window);

      // A pick the store can't answer is refused before anything is written.
      const refused = await window.evaluate(async ({ auth, agentId }) => {
        const r = await fetch('/api/v1/generate-text-stream', {
          method: 'POST', headers: { 'content-type': 'application/json', ...auth },
          body: JSON.stringify({ aiConfig: { aiVendor: 'coding' }, prompt: { prompt: 'Nothing', attachments: [], instructionId: 'no-such-instruction', instructionVersion: '1' }, agentId, conversationId: null, client: 'web' }),
        });
        return { status: r.status, body: JSON.parse((await r.text()).trim()) as Record<string, unknown> };
      }, { auth: AUTH, agentId: bundledAgent(agent) });
      expect(refused).toMatchObject({ status: 404, body: { t: 'done', status: 'error', code: 'INSTRUCTION_NOT_FOUND' } });
      expect(await rows(app, 'select count(*) as n from build_conversations')).toEqual([{ n: 0 }]);

      const prompt = `Review the README (${agent})`;
      const turn = window.evaluate(async ({ auth, agentId, prompt, instructionId }) => {
        const r = await fetch('/api/v1/generate-text-stream', {
          method: 'POST', headers: { 'content-type': 'application/json', ...auth },
          body: JSON.stringify({ aiConfig: { aiVendor: 'coding' }, prompt: { prompt, attachments: [], instructionId, instructionVersion: '2' }, agentId, conversationId: null, client: 'web' }),
        });
        const frames = (await r.text()).split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line) as Record<string, unknown>);
        return { status: r.status, conversationId: r.headers.get('X-Conversation-Id'), frames };
      }, { auth: AUTH, agentId: bundledAgent(agent), prompt, instructionId: INSTRUCTION_ID });
      await approveRun(app, agent);
      const result = await turn;
      expect(result.status).toBe(200);
      expect(result.frames.at(-1)).toMatchObject({ t: 'done', status: 'ok' });
      const conversationId = result.conversationId!;

      // The CLI was given the rendered text, after the level note and ahead of the context pack.
      const given = givenInstructions(agent, jobRunInput(record, prompt));
      expect(given).toContain(RENDERED);
      expect(given.startsWith(RENDERED)).toBe(false);
      const pack = given.indexOf('# Notes from past work in this folder');
      if (pack >= 0) expect(given.indexOf(RENDERED)).toBeLessThan(pack);

      // The records name it; the text itself stays out of them.
      expect(await rows(app, 'select instruction_id, instruction_version, status from build_jobs')).toEqual([{ instruction_id: INSTRUCTION_ID, instruction_version: '2', status: 'finished' }]);
      expect(await rows(app, `select instruction_id, instruction_version from build_messages where role = 'user'`)).toEqual([{ instruction_id: INSTRUCTION_ID, instruction_version: '2' }]);
      expect(JSON.stringify(await rows(app, 'select * from build_jobs'))).not.toContain('MARKER-UA-547');
      const history = await window.evaluate(async ({ auth, id }) => (await fetch(`/api/v1/chat?conversationId=${encodeURIComponent(id)}`, { headers: auth })).json() as Promise<{ promptAndResponseList: { prompt: Record<string, string> }[] }>, { auth: AUTH, id: conversationId });
      expect(history.promptAndResponseList[0].prompt).toMatchObject({ instructionId: INSTRUCTION_ID, instructionVersion: '2', prompt });

      // The Usage card's call is answered here, with the chat.
      const usage = await window.evaluate(async ({ auth, id }) => {
        const r = await fetch(`/api/v1/instruction/${encodeURIComponent(id)}/usage`, { headers: auth });
        return { status: r.status, body: await r.json() as Record<string, unknown> };
      }, { auth: AUTH, id: INSTRUCTION_ID });
      expect(usage).toMatchObject({ status: 200, body: { usageCount: 1, omitted: 0, conversations: [{ conversationId }] } });
    });
  }
});
