import { ElectronApplication, expect, Page } from '@playwright/test';
import fs from 'fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'path';
import { hostToken, type HostIdentity, type HostUser } from '../../src/facade/types';
import type { CallRecord } from '../../src/main/callRecord';
import type { SyncStatus } from '../../src/sync/syncEngine';
import { CLEAN_SHELL_ENV } from '../cleanShell';
import { FAKE_CLI_ENV, fixturePath } from '../fake-cli/fakeCli';
import schema from '../facade/streamSchema.json';
import { validate } from '../facade/validateSchema';
import { APP_DIR, FAKE_CLAUDE_CODE_ENV, FAKE_CODEX_ENV, pressRun, realEngineEnv, windowTitled } from './app';

/*
 * Runs of the app on the real Mac web build (UA-466): the page served from the app scheme, its
 * API calls answered by the facade, the coding CLI the fake one. Shared by the offline suite and
 * the signed-in sync suite.
 */

/** The Mac web build the suites serve: E2E_WEB_BUILD, else genai-react-app's build-mac next to this app. */
export const WEB_BUILD = process.env.E2E_WEB_BUILD || path.join(APP_DIR, '..', 'genai-react-app', 'build-mac');
export const WEB_BUILD_HELP = `no Mac web build at ${WEB_BUILD}: run \`CI=true npm run build:mac:development\` in genai-react-app, or set E2E_WEB_BUILD`;

export function hasWebBuild(): boolean {
  return fs.existsSync(path.join(WEB_BUILD, 'index.html'));
}

/**
 * E2E_ENGINE=1 runs the web-build suites with the real sidecar from this checkout (realEngineEnv,
 * source mode): the page's calls are relayed to it, and the rows it keeps are read through the relay.
 */
export const WITH_ENGINE = process.env.E2E_ENGINE === '1';

/** The app's env for the sidecar when the suite runs WITH_ENGINE; none otherwise. */
export function suiteEngineEnv(): Record<string, string> {
  if (!WITH_ENGINE) return {};
  const env = realEngineEnv();
  if (!env) throw new Error('E2E_ENGINE=1 needs the Mac venv (genai-engine/.venv-mac) or GENFLOWLY_ENGINE_PYTHON.');
  return env;
}

interface FacadeProbe {
  __unbiaseRunner: { facadeCall(method: string, apiPath: string, body?: unknown): Promise<{ status: number; body: string }> };
}

/** One of the page's calls, made by the main process through the facade as the app is; its status and parsed body. */
export async function facadeJson<T = unknown>(app: ElectronApplication, method: string, apiPath: string, body?: unknown): Promise<{ status: number; body: T }> {
  const answer = await app.evaluate((_electron, [m, p, b]) => (globalThis as unknown as FacadeProbe).__unbiaseRunner.facadeCall(m as string, p as string, b), [method, apiPath, body] as const);
  let parsed: unknown;
  try {
    parsed = answer.body ? JSON.parse(answer.body) : null;
  } catch {
    parsed = answer.body;
  }
  return { status: answer.status, body: parsed as T };
}

/**
 * With the sidecar a new Mac opens on the AI data consent and the setup (UA-616): agreed and done
 * here through the facade, as the page's buttons would, once the sidecar answers; the page is
 * loaded again. Without it, This Mac is set up already.
 */
export async function pastFirstRun(app: ElectronApplication, window: Page, engine = WITH_ENGINE): Promise<void> {
  if (!engine) return;
  // Waited for with a read: a change is made once, so the suites can tell a refused one.
  await expect.poll(async () => (await facadeJson(app, 'GET', '/api/v1/profile')).status, { timeout: 120_000, intervals: [500] }).toBe(200);
  for (const route of ['/api/v1/profile/ai-data-consent', '/api/v1/profile/onboarding-completed']) {
    expect((await facadeJson(app, 'POST', route, {})).status).toBe(200);
  }
  await window.reload();
  await pageReady(window);
}

/** Rows of the sidecar's SQLite file in a profile, read only (its `items` table: `account_id`, `tbl`, `pk`, `body` as JSON). */
export function engineRows(profile: string, sql: string, ...params: string[]): Record<string, unknown>[] {
  const file = path.join(profile, 'engine-data', 'engine.sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all(...params) as Record<string, unknown>[];
  } finally {
    db.close();
  }
}

/** An origin nothing listens on: our API unreachable, as a Mac with no network sees it. */
export const UNREACHABLE_API = 'http://127.0.0.1:1';

export type FakeAgent = 'codex' | 'claude-code';

/**
 * The app's environment for a web-build run with the fake CLI standing in for one coding agent,
 * replaying `fixture` for the job; the other CLIs aren't installed.
 */
export function fakeCliEnv(agent: FakeAgent, fixture: string): Record<string, string> {
  return {
    ...(agent === 'codex' ? FAKE_CODEX_ENV : FAKE_CLAUDE_CODE_ENV),
    GENFLOWLY_CLI_PASS_ENV: FAKE_CLI_ENV.join(','),
    FAKE_CLI_FIXTURE: fixturePath(agent, fixture),
    GENFLOWLY_TEST_SECRETS: '{}',
    ...CLEAN_SHELL_ENV,
  };
}

/** The bundled agent that runs with this CLI. */
export function bundledAgent(agent: FakeAgent): string {
  return `bundled:${agent}`;
}

/** The run dialog's title for this CLI. */
export function runDialogTitle(agent: FakeAgent): string {
  return agent === 'codex' ? 'Run Codex?' : 'Run Claude Code?';
}

/** Waits for the web app to have rendered. */
export async function pageReady(window: Page, timeout = 30_000): Promise<void> {
  await expect.poll(() => window.evaluate(() => document.querySelector('#root')?.childElementCount ?? 0), { timeout }).toBeGreaterThan(0);
}

interface WebBuildProbe {
  __unbiaseRunner: {
    identity(): HostIdentity;
    sync(): SyncStatus;
    job(): string | null;
    logs: string;
    testSignIn(token: string, user: HostUser): void;
    rows(sql: string, ...params: unknown[]): Record<string, unknown>[];
  };
}

export function identityOf(app: ElectronApplication): Promise<HostIdentity> {
  return app.evaluate(() => (globalThis as unknown as WebBuildProbe).__unbiaseRunner.identity());
}

/** What the page sends in place of a token, for the account in use when it is asked for. */
export function pageToken(window: Page): Promise<string> {
  return window.evaluate(async () => {
    const identity = await (window as unknown as { unbiaseCode: { identity(): Promise<{ user?: { id: string } }> } }).unbiaseCode.identity();
    return identity.user?.id ?? 'local';
  }).then((account) => `Bearer ${hostToken(account)}`);
}

export function syncStatus(app: ElectronApplication): Promise<SyncStatus> {
  return app.evaluate(() => (globalThis as unknown as WebBuildProbe).__unbiaseRunner.sync());
}

export function runningJob(app: ElectronApplication): Promise<string | null> {
  return app.evaluate(() => (globalThis as unknown as WebBuildProbe).__unbiaseRunner.job());
}

/** Signs the app in without Auth0, as the identity service's test hook does. */
export function testSignIn(app: ElectronApplication, token: string, user: HostUser): Promise<void> {
  return app.evaluate(({}, args) => (globalThis as unknown as WebBuildProbe).__unbiaseRunner.testSignIn(args.token, args.user), { token, user });
}

/** Rows of the Build store, read in the main process. */
export function rows<T extends Record<string, unknown> = Record<string, unknown>>(app: ElectronApplication, sql: string, ...params: unknown[]): Promise<T[]> {
  return app.evaluate(({}, args) => (globalThis as unknown as WebBuildProbe).__unbiaseRunner.rows(args.sql, ...args.params), { sql, params }) as Promise<T[]>;
}

/** The runner log's lines, parsed; a line that isn't JSON is left out. */
export async function logLines(app: ElectronApplication): Promise<Record<string, unknown>[]> {
  const folder = await app.evaluate(() => (globalThis as unknown as WebBuildProbe).__unbiaseRunner.logs);
  return fs.readFileSync(path.join(folder, 'runner.log'), 'utf8').split('\n').flatMap((line) => {
    try {
      return [JSON.parse(line) as Record<string, unknown>];
    } catch {
      return [];
    }
  });
}

/** The log's lines since this launch: a profile's log outlives its launches, and each starts with a `started` line. */
export async function launchLog(app: ElectronApplication): Promise<Record<string, unknown>[]> {
  const lines = await logLines(app);
  const started = lines.map((line) => line.event).lastIndexOf('started');
  return started >= 0 ? lines.slice(started) : lines;
}

/** The facade's lines of this launch: one per call the page made. */
export async function facadeCalls(app: ElectronApplication): Promise<{ method: string; path: string; class: string; status: number }[]> {
  return (await launchLog(app)).filter((line) => line.event === 'facade') as unknown as { method: string; path: string; class: string; status: number }[];
}

/** Every call of this launch with its query and, of a refusal, its code (callRecord.ts), in the order they were answered. */
export function pageCalls(app: ElectronApplication): Promise<CallRecord[]> {
  return app.evaluate(() => (globalThis as unknown as { __unbiaseRunner: { pageCalls(): CallRecord[] } }).__unbiaseRunner.pageCalls());
}

/**
 * Has the page keep every frame of its generation streams: fetch is wrapped so the NDJSON body is
 * read twice, once by the page and once into `window.__frames`. Call before the turn.
 */
export async function recordFrames(window: Page): Promise<void> {
  await window.evaluate(() => {
    const w = window as unknown as { __frames: string[]; __firstFrameMs: number[]; fetch: typeof fetch };
    w.__frames = [];
    w.__firstFrameMs = [];
    const original = w.fetch;
    w.fetch = async (...args: Parameters<typeof fetch>) => {
      const url = typeof args[0] === 'string' ? args[0] : args[0] instanceof URL ? args[0].href : args[0].url;
      const sentAt = performance.now();
      const response = await original(...args);
      if (!url.includes('generate-text-stream') || !response.body) return response;
      const [forPage, forTest] = response.body.tee();
      void (async () => {
        const reader = forTest.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let first = true;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (first) {
            w.__firstFrameMs.push(Math.round(performance.now() - sentAt));
            first = false;
          }
          buffer += decoder.decode(value, { stream: true });
          let at: number;
          while ((at = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, at);
            buffer = buffer.slice(at + 1);
            if (line.trim()) w.__frames.push(line);
          }
        }
        if (buffer.trim()) w.__frames.push(buffer);
      })();
      return new Response(forPage, { status: response.status, statusText: response.statusText, headers: response.headers });
    };
  });
}

/** How long each generation stream took from the request to its first bytes, in ms, in order. */
export function firstFrameMs(window: Page): Promise<number[]> {
  return window.evaluate(() => (window as unknown as { __firstFrameMs?: number[] }).__firstFrameMs ?? []);
}

/** The facade's p95 over this launch's calls, in ms, from the log's `ms` field. */
export async function facadeP95(app: ElectronApplication): Promise<{ p95: number; calls: number }> {
  const times = (await launchLog(app)).filter((line) => line.event === 'facade').map((line) => Number(line.ms)).sort((a, b) => a - b);
  return { p95: times.length ? times[Math.min(times.length - 1, Math.ceil(times.length * 0.95) - 1)] : 0, calls: times.length };
}

/** The frames recorded so far, parsed. */
export async function frames(window: Page): Promise<Record<string, unknown>[]> {
  const lines = await window.evaluate(() => (window as unknown as { __frames?: string[] }).__frames ?? []);
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>);
}

/** Waits for the turn's terminal frame, then returns every frame. */
export async function turnFrames(window: Page, timeout: number): Promise<Record<string, unknown>[]> {
  await expect.poll(async () => (await frames(window)).some((frame) => frame.t === 'done'), { timeout }).toBe(true);
  return frames(window);
}

/** Every way a frame breaks the stream contract (test/facade/streamSchema.json); none means every frame is valid. */
export function contractProblems(all: Record<string, unknown>[]): string[] {
  return all.flatMap((frame) => validate(frame, schema as Record<string, unknown>).map((problem) => `${JSON.stringify(frame).slice(0, 120)}: ${problem}`));
}

/** A turn from the Build composer as a person makes it: the agent picked, the prompt typed, Generate. */
export async function startTurn(window: Page, agentId: string, prompt: string): Promise<void> {
  const picker = window.getByTestId('agent-picker-select');
  await expect(picker).toBeVisible({ timeout: 30_000 });
  await picker.selectOption(agentId);
  await window.getByRole('textbox').first().fill(prompt);
  await window.getByTestId('generate-button').click();
}

/** Answers the run dialog with Run, at the level given (Edit files unless named), when the dialog offers it. */
export async function approveRun(app: ElectronApplication, agent: FakeAgent, level: 'read' | 'edit' | 'edit_and_run' = 'edit', timeout = 30_000): Promise<void> {
  const dialog = await windowTitled(app, runDialogTitle(agent), timeout);
  const choice = dialog.locator(`input[name=level][value=${level}]`);
  if (await choice.count()) await choice.check();
  await pressRun(dialog);
}

/** The conversation id in the window's Build URL, once the turn has one. */
export async function conversationIdOf(window: Page, timeout = 30_000): Promise<string> {
  await expect(window).toHaveURL(/\/build\/[^/?#]+$/, { timeout });
  return decodeURIComponent(new URL(window.url()).pathname.split('/')[2]);
}

/** What the fake CLI recorded (FAKE_CLI_RECORD_INPUT) for its job run: the one start given the prompt, not a version or sign-in check. */
export function jobRunInput(file: string, prompt: string): { argv: string[]; appendSystemPrompt: string | null } {
  const starts = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line) as { argv: string[]; appendSystemPrompt: string | null });
  const found = starts.filter((start) => start.argv.includes(prompt));
  expect(found).toHaveLength(1);
  return found[0];
}

/** The instruction text the CLI was given: Codex's developer_instructions, Claude Code's appended system prompt. */
export function givenInstructions(agent: FakeAgent, input: { argv: string[]; appendSystemPrompt: string | null }): string {
  if (agent === 'claude-code') return input.appendSystemPrompt ?? '';
  const setting = input.argv.find((arg) => arg.startsWith('developer_instructions='));
  return setting ? (JSON.parse(setting.slice('developer_instructions='.length)) as string) : '';
}

/** Waits for the boot splash (public/index.html) to be gone, as it is once the page's session check settles; answers how long that took. */
export async function splashGone(window: Page, timeout = 15_000): Promise<number> {
  const started = Date.now();
  await expect(window.locator('#splash')).toHaveCount(0, { timeout });
  return Date.now() - started;
}
