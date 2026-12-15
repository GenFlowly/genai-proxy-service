import fs from 'fs';
import os from 'os';
import path from 'path';
import { describeConformance } from '../../../test/adapters/conformance';
import { FAKE_CLI_ENV, FAKE_CLI_PATH, fixturePath } from '../../../test/fake-cli/fakeCli';
import { LEVEL_NOTES } from '../claude-code';
import { AgentEvent, PERMISSION_LEVELS } from '../types';
import { createOpenCodeAdapter, FORBIDDEN_FLAGS, LEVEL_AGENTS, LEVEL_BLOCKED, LEVEL_FLAGS, LEVEL_TOOLS, LEVELS, LEVELS_NOTE, RUN_FOLDER_PREFIX, runConfig, runEnv, SESSION_TITLE, sweepRunFolders } from './index';
import { openCodeCacheFolder } from './sandbox';
import { OpenCodeParser, UnsupportedOutput } from './parser';

describeConformance({
  make: () => createOpenCodeAdapter({ isPackaged: false, passEnv: FAKE_CLI_ENV }),
  agent: 'opencode',
  cliPathEnv: 'GENFLOWLY_CLI_PATH_OPENCODE',
  levelFlags: LEVEL_FLAGS,
  forbiddenFlags: [...FORBIDDEN_FLAGS, '--dangerously-skip-permissions'],
  version: '2.5.1',
  // OpenCode's own free models need no sign-in, so it has none to check (UA-116).
  signInArgs: null,
  differences: {
    // The network dropped mid-run: OpenCode's error type is the reason.
    failingCommand: {
      result: { status: 'failed', exitCode: 1, error: { code: 'CODING_AGENT_FAILED', params: { exitCode: '1', reason: 'provider.transport' } } },
      lastEvent: { type: 'final', isError: true },
    },
    // Stopped, OpenCode prints nothing more.
    stoppedCommandExit: null,
  },
});

/** The recorded stdout lines of a fixture. */
const lines = (scenario: string): string[] =>
  fs.readFileSync(fixturePath('opencode', scenario), 'utf8').split('\n')
    .filter((l) => l.trim() && !l.startsWith('//')).map((l) => JSON.parse(l))
    .flatMap((step: { stdout?: string; onStop?: { stdout: string[] } }) => [...(step.stdout !== undefined ? [step.stdout] : []), ...(step.onStop?.stdout ?? [])]);

const FOLDER = '/Users/dev/demo';
const parse = (scenario: string, parser = new OpenCodeParser(FOLDER)) => ({ parser, events: lines(scenario).flatMap((line) => parser.line(line)) });

const config = (level: (typeof PERMISSION_LEVELS)[number], extra: Partial<Parameters<typeof runConfig>[0]> = {}) =>
  runConfig({ level, notesFile: '/run/level.md', ...extra }) as {
    agents: Record<string, { permissions: { action: string; resource: string; effect: string }[]; steps?: number }>;
    permissions: { action: string; resource: string; effect: string }[];
    policies: { action: string; resource: string; effect: string }[];
    default_agent: string;
    [key: string]: unknown;
  };

describe('OpenCode: the command line', () => {
  const adapter = createOpenCodeAdapter({ isPackaged: true });

  it('runs headless with a private server, JSON out, archived, as the level\'s agent, with the prompt after --', () => {
    const args = adapter.args({ prompt: '-p looks like a flag', folder: '/tmp', level: 'edit', model: 'opencode/big-pickle' });
    expect(args).toEqual(['run', '--standalone', '--format', 'json', '--archived', '--title', SESSION_TITLE,
      '--agent', 'unbiase-edit', '--model', 'opencode/big-pickle', '--', '-p looks like a flag']);
  });

  it("passes no model when the step names none, so OpenCode's default is used", () => {
    expect(adapter.args({ prompt: 'p', folder: '/tmp', level: 'read' })).not.toContain('--model');
  });

  it('never approves everything: no --auto at any level', () => {
    for (const level of PERMISSION_LEVELS) expect(adapter.args({ prompt: 'p', folder: '/tmp', level })).not.toContain('--auto');
  });
});

describe('OpenCode: the permission mapping', () => {
  it.each(PERMISSION_LEVELS)('%s: its agent starts from "deny all" and gets back only the level\'s tools', (level) => {
    const c = config(level);
    const rules = c.agents[LEVEL_AGENTS[level]].permissions;
    expect(c.default_agent).toBe(LEVEL_AGENTS[level]);
    expect(rules[0]).toEqual({ action: '*', resource: '*', effect: 'deny' });
    expect(rules.slice(1)).toEqual(LEVEL_TOOLS[level].map((action) => ({ action, resource: '*', effect: 'allow' })));
    // Every other agent may do nothing.
    expect(c.permissions).toEqual([{ action: '*', resource: '*', effect: 'deny' }]);
  });

  it('gives the levels exactly these tools: none runs commands', () => {
    expect(LEVEL_TOOLS).toEqual({
      read: ['read', 'grep', 'glob'],
      edit: ['read', 'grep', 'glob', 'edit'],
      edit_and_run: ['read', 'grep', 'glob', 'edit'],
    });
  });

  it('offers Read only and Edit files, and says why not Edit files and run commands', () => {
    const adapter = createOpenCodeAdapter({ isPackaged: true });
    expect(adapter.levels).toEqual(['read', 'edit']);
    expect(LEVELS).toEqual(['read', 'edit']);
    expect(adapter.levelsNote).toBe(LEVELS_NOTE);
    expect(LEVELS_NOTE).toMatch(/can't run commands/);
  });

  it.each(PERMISSION_LEVELS)('%s: policies block what the level must never do, and saved approvals', (level) => {
    expect(config(level).policies).toEqual([
      ...LEVEL_BLOCKED[level].map((action) => ({ action: 'tool.use', resource: `${action}:*`, effect: 'deny' })),
      { action: 'experimental.permission.save', resource: '*', effect: 'deny' },
    ]);
    expect(LEVEL_BLOCKED.read).toEqual(['edit', 'shell', 'external_directory']);
    expect(LEVEL_BLOCKED.edit).toEqual(['shell', 'external_directory']);
    expect(LEVEL_BLOCKED.edit_and_run).toEqual(['shell', 'external_directory']);
  });

  it.each(PERMISSION_LEVELS)('%s: never a setting that allows everything', (level) => {
    const c = config(level, { servers: [{ name: 'fake-local', kind: 'local', command: 'node', args: [] }] });
    const all = [...c.permissions, ...Object.values(c.agents).flatMap((a) => a.permissions)];
    expect(all.filter((r) => r.effect === 'allow' && (r.action === '*' || r.action.startsWith('*')))).toEqual([]);
    expect(all.some((r) => r.effect === 'ask')).toBe(false);
    expect(c.policies.every((r) => r.effect === 'deny')).toBe(true);
    expect(JSON.stringify(c)).not.toMatch(/"permission"\s*:\s*"allow"|bypass|skip/i);
  });

  it('runs no formatter or language server, shares nothing, never updates itself, and reads the level\'s note', () => {
    expect(config('read')).toMatchObject({ formatter: false, lsp: false, share: 'disabled', autoupdate: false, instructions: ['/run/level.md'] });
  });

  it('sets no shell, and the turn cap as the agent\'s steps', () => {
    expect(config('edit')).not.toHaveProperty('shell');
    expect(config('edit', { maxTurns: 6 }).agents['unbiase-edit'].steps).toBe(6);
  });

  it("gives OpenCode a home of the run's own: none of the person's config, data or sign-ins; the project's config, Claude Code's files and updates off; ours the whole config", () => {
    const env = runEnv('/run', '/Users/someone', { a: 1 });
    expect(env).toEqual({
      OPENCODE_CONFIG_DIR: '/run/config',
      XDG_DATA_HOME: '/run/data',
      XDG_STATE_HOME: '/run/state',
      XDG_CACHE_HOME: openCodeCacheFolder('/Users/someone'),
      TMPDIR: '/run/tmp',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_CONFIG_CONTENT: '{"a":1}',
    });
  });
});

describe('OpenCode: a run on the fake CLI', () => {
  let folder: string;
  let temp: string;
  const saved = { ...process.env };
  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-run-'));
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-temp-'));
    fs.writeFileSync(path.join(folder, 'README.md'), '# Demo\n');
    process.env.GENFLOWLY_CLI_PATH_OPENCODE = FAKE_CLI_PATH;
  });
  afterEach(() => {
    process.env = { ...saved };
    fs.rmSync(folder, { recursive: true, force: true });
    fs.rmSync(temp, { recursive: true, force: true });
  });

  it('starts OpenCode in the folder with our config and the level note, none of our variables, and leaves nothing behind', async () => {
    const out = path.join(folder, 'env.jsonl');
    fs.writeFileSync(out, '{"stdout":"{\\"type\\":\\"step_start\\",\\"part\\":{}}"}\n{"exit":0}\n');
    process.env.FAKE_CLI_FIXTURE = out;
    const planted = ['GENFLOWLY', 'TEST', 'TOKEN'].join('_');
    process.env[planted] = 'planted';
    process.env.OPENAI_API_KEY = ['not', 'ours', 'either'].join('-');
    const seen: string[] = [];
    const adapter = createOpenCodeAdapter({ isPackaged: false, passEnv: ['FAKE_CLI_FIXTURE'], tempDir: temp });
    const run = await adapter.start({ prompt: 'p', folder, level: 'read' });
    const [runDir] = fs.readdirSync(temp);
    expect(runDir.startsWith(RUN_FOLDER_PREFIX)).toBe(true);
    expect(fs.readFileSync(path.join(temp, runDir, 'level.md'), 'utf8')).toBe(`${LEVEL_NOTES.read}\n`);
    for await (const event of run.events) seen.push(event.type);
    expect((await run.result).status).toBe('finished');
    expect(fs.readdirSync(temp)).toEqual([]);
    expect(seen).toEqual(['final']);
  });

  it("gives OpenCode only PATH, the basics and our settings: no token or vendor key of ours", async () => {
    const script = path.join(folder, 'print-env.sh');
    fs.writeFileSync(script, '#!/bin/sh\nenv | cut -d= -f1 | sort > "$PWD/env.txt"\nprintf "%s" "$OPENCODE_CONFIG_CONTENT" > "$PWD/config.json"\n', { mode: 0o755 });
    process.env.GENFLOWLY_CLI_PATH_OPENCODE = script;
    process.env[['GENFLOWLY', 'TEST', 'TOKEN'].join('_')] = 'planted';
    process.env.ANTHROPIC_API_KEY = ['also', 'not', 'passed'].join('-');
    process.env.OPENAI_API_KEY = ['not', 'ours', 'either'].join('-');
    const run = await createOpenCodeAdapter({ isPackaged: false, tempDir: temp }).start({ prompt: 'p', folder, level: 'edit', model: 'opencode/big-pickle' });
    for await (const event of run.events) void event;
    await run.result;
    const names = fs.readFileSync(path.join(folder, 'env.txt'), 'utf8').split('\n').filter(Boolean);
    const allowed = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
      'OPENCODE_CONFIG_DIR', 'OPENCODE_DISABLE_PROJECT_CONFIG', 'OPENCODE_DISABLE_CLAUDE_CODE', 'OPENCODE_DISABLE_AUTOUPDATE', 'OPENCODE_CONFIG_CONTENT',
      // The shell's own.
      'PWD', 'SHLVL', '_', 'OLDPWD', '__CF_USER_TEXT_ENCODING'];
    expect(names.filter((name) => !allowed.includes(name))).toEqual([]);
    expect(names).toEqual(expect.arrayContaining(['PATH', 'HOME', 'OPENCODE_CONFIG_CONTENT', 'OPENCODE_DISABLE_PROJECT_CONFIG']));
    const written = JSON.parse(fs.readFileSync(path.join(folder, 'config.json'), 'utf8'));
    expect(written.default_agent).toBe('unbiase-edit');
    expect(written.agents['unbiase-edit'].permissions[0]).toEqual({ action: '*', resource: '*', effect: 'deny' });
  });

  it("the model reaches the command line; a blank model leaves OpenCode's default", async () => {
    const fixture = path.join(folder, 'one.jsonl');
    fs.writeFileSync(fixture, '{"exit":0}\n');
    process.env.FAKE_CLI_FIXTURE = fixture;
    const adapter = createOpenCodeAdapter({ isPackaged: false, passEnv: ['FAKE_CLI_FIXTURE'], tempDir: temp });
    // The fake CLI prints its argv on stderr; the adapter reads stdout only, so it's captured from a wrapper.
    const wrapper = path.join(folder, 'wrap.sh');
    fs.writeFileSync(wrapper, `#!/bin/sh\nprintf '%s\\n' "$@" > "$PWD/argv.txt"\nexec "${process.execPath}" "${FAKE_CLI_PATH}" "$@"\n`, { mode: 0o755 });
    process.env.GENFLOWLY_CLI_PATH_OPENCODE = wrapper;
    for (const model of ['opencode/hy4-flash-free', null]) {
      const run = await adapter.start({ prompt: 'Do it.', folder, level: 'edit', model });
      for await (const event of run.events) void event;
      await run.result;
      const got = fs.readFileSync(path.join(folder, 'argv.txt'), 'utf8').trim().split('\n');
      if (model) expect(got.slice(got.indexOf('--model'), got.indexOf('--model') + 2)).toEqual(['--model', model]);
      else expect(got).not.toContain('--model');
      expect(got.slice(-2)).toEqual(['--', 'Do it.']);
    }
  });

  it('runs OpenCode in the sandbox, with the profile in the run folder', async () => {
    const wrapper = path.join(folder, 'wrap.sh');
    // The CLI started is sandbox-exec; what it runs is the CLI: record both.
    fs.writeFileSync(wrapper, `#!/bin/sh\nprintf '%s\\n' "$@" > "$PWD/argv.txt"\n`, { mode: 0o755 });
    process.env.GENFLOWLY_CLI_PATH_OPENCODE = wrapper;
    const run = await createOpenCodeAdapter({ isPackaged: false, tempDir: temp }).start({ prompt: 'p', folder, level: 'edit' });
    const [runDir] = fs.readdirSync(temp);
    const profile = fs.readFileSync(path.join(temp, runDir, 'opencode.sb'), 'utf8');
    for await (const event of run.events) void event;
    await run.result;
    expect(fs.readFileSync(path.join(folder, 'argv.txt'), 'utf8').split('\n')[0]).toBe('run');
    expect(profile).toContain(`(subpath ${JSON.stringify(folder)})`);
    expect(profile).toContain('(deny file-read*');
  });

  it('a link in the folder to a folder around it: no run, and says why', async () => {
    fs.symlinkSync('..', path.join(folder, 'up'));
    process.env.GENFLOWLY_CLI_PATH_OPENCODE = FAKE_CLI_PATH;
    const run = await createOpenCodeAdapter({ isPackaged: false, tempDir: temp }).start({ prompt: 'p', folder, level: 'read' });
    const events: AgentEvent[] = [];
    for await (const event of run.events) events.push(event);
    expect(await run.result).toMatchObject({ status: 'failed', error: { code: 'CODING_AGENT_FAILED', params: { reason: 'link_outside' } } });
    expect(events[0]).toMatchObject({ type: 'error', text: expect.stringMatching(/has a link to .*a folder around it/) });
    expect(fs.readdirSync(temp)).toEqual([]);
  });

  it('a link in the folder to a file outside it: the sandbox denies that file', async () => {
    const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-elsewhere-'));
    fs.writeFileSync(path.join(elsewhere, 'private.txt'), 'private');
    fs.symlinkSync(path.join(elsewhere, 'private.txt'), path.join(folder, 'private.txt'));
    const wrapper = path.join(folder, 'copy-profile.sh');
    fs.writeFileSync(wrapper, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    process.env.GENFLOWLY_CLI_PATH_OPENCODE = wrapper;
    try {
      const run = await createOpenCodeAdapter({ isPackaged: false, tempDir: temp }).start({ prompt: 'p', folder, level: 'read' });
      const [runDir] = fs.readdirSync(temp);
      const profile = fs.readFileSync(path.join(temp, runDir, 'opencode.sb'), 'utf8');
      for await (const event of run.events) void event;
      await run.result;
      expect(profile).toContain(`(deny file-read* file-write*\n  (subpath ${JSON.stringify(fs.realpathSync(path.join(elsewhere, 'private.txt')))})`);
    } finally {
      fs.rmSync(elsewhere, { recursive: true, force: true });
    }
  });

  it("refuses Edit files and run commands, which OpenCode isn't offered, without starting it", async () => {
    process.env.GENFLOWLY_CLI_PATH_OPENCODE = path.join(folder, 'never-run');
    const run = await createOpenCodeAdapter({ isPackaged: false, tempDir: temp }).start({ prompt: 'p', folder, level: 'edit_and_run' });
    const events: AgentEvent[] = [];
    for await (const event of run.events) events.push(event);
    expect(await run.result).toMatchObject({ status: 'failed', error: { code: 'CODING_AGENT_FAILED', params: { reason: 'level_unavailable' } } });
    expect(events).toEqual([{ type: 'error', code: 'CODING_AGENT_FAILED', text: LEVELS_NOTE }]);
    expect(fs.readdirSync(temp)).toEqual([]);
  });

  it("a leftover run folder is swept only once the app that made it is gone", () => {
    const mine = fs.mkdtempSync(path.join(temp, RUN_FOLDER_PREFIX));
    fs.writeFileSync(path.join(mine, 'owner'), String(process.pid));
    const dead = fs.mkdtempSync(path.join(temp, RUN_FOLDER_PREFIX));
    fs.writeFileSync(path.join(dead, 'owner'), '999999');
    const fresh = fs.mkdtempSync(path.join(temp, RUN_FOLDER_PREFIX));
    const other = fs.mkdtempSync(path.join(temp, 'something-else-'));
    expect(sweepRunFolders(temp)).toBe(1);
    expect(fs.readdirSync(temp).sort()).toEqual([path.basename(mine), path.basename(fresh), path.basename(other)].sort());
  });

  it('stop: also ends a child OpenCode put in a process group of its own, within 2 s', async () => {
    const fixture = path.join(folder, 'tree.jsonl');
    fs.writeFileSync(fixture, [{ spawnChild: { pidFile: 'child.pid', detached: true } }, { sleepMs: 60_000 }].map((s) => JSON.stringify(s)).join('\n'));
    process.env.FAKE_CLI_FIXTURE = fixture;
    // The fake CLI ignores SIGTERM here, as a hung OpenCode would.
    const stubborn = path.join(folder, 'stubborn.sh');
    fs.writeFileSync(stubborn, `#!/bin/sh\ntrap '' TERM\n"${process.execPath}" "${FAKE_CLI_PATH}" "$@"\n`, { mode: 0o755 });
    process.env.GENFLOWLY_CLI_PATH_OPENCODE = stubborn;
    const run = await createOpenCodeAdapter({ isPackaged: false, passEnv: ['FAKE_CLI_FIXTURE'], tempDir: temp }).start({ prompt: 'p', folder, level: 'read' });
    const pidFile = path.join(folder, 'child.pid');
    for (let i = 0; i < 50 && !fs.existsSync(pidFile); i++) await new Promise((r) => setTimeout(r, 100));
    const child = Number(fs.readFileSync(pidFile, 'utf8'));
    const alive = () => { try { process.kill(child, 0); return true; } catch { return false; } };
    expect(alive()).toBe(true);
    const started = Date.now();
    await run.stop();
    for (let i = 0; i < 10 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
    expect(alive()).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect((await run.result).status).toBe('stopped');
  }, 20_000);

  it('a child left running in a group of its own ends with the run when OpenCode ends by itself', async () => {
    const fixture = path.join(folder, 'leftover.jsonl');
    fs.writeFileSync(fixture, [{ spawnChild: { pidFile: 'left.pid', detached: true } }, { sleepMs: 1_500 }, { exit: 0 }].map((s) => JSON.stringify(s)).join('\n'));
    process.env.FAKE_CLI_FIXTURE = fixture;
    const run = await createOpenCodeAdapter({ isPackaged: false, passEnv: ['FAKE_CLI_FIXTURE'], tempDir: temp }).start({ prompt: 'p', folder, level: 'read' });
    for await (const event of run.events) void event;
    await run.result;
    const child = Number(fs.readFileSync(path.join(folder, 'left.pid'), 'utf8'));
    const alive = () => { try { process.kill(child, 0); return true; } catch { return false; } };
    for (let i = 0; i < 10 && alive(); i++) await new Promise((r) => setTimeout(r, 100));
    expect(alive()).toBe(false);
  }, 20_000);
});

describe('OpenCode: every recorded line', () => {
  it.each(['happy-path', 'edit-files', 'exit-nonzero', 'long-run', 'stopped', 'unknown-model', 'provider-not-connected', 'free-limit', 'mcp-recorded'])('%s parses', (scenario) => {
    expect(() => parse(scenario)).not.toThrow();
  });

  it('happy path: a message, the read, the edit, the command with its exit code and output, and the answer', () => {
    const { events, parser } = parse('happy-path');
    expect(events.map((e) => (e.type === 'command' ? `command:${e.status}` : e.type)))
      .toEqual(['message', 'file_read', 'file_edit', 'command:started', 'command:finished', 'message']);
    expect(events.find((e) => e.type === 'file_read')).toEqual({ type: 'file_read', path: '/Users/dev/demo/README.md' });
    expect(events.find((e) => e.type === 'file_edit')).toEqual({ type: 'file_edit', path: '/Users/dev/demo/README.md' });
    expect(events.find((e) => e.type === 'command' && e.status === 'finished'))
      .toMatchObject({ command: 'git status', exitCode: 0, output: expect.stringContaining('modified:   README.md') });
    expect(parser.finalAnswer).toMatch(/^Done\. Added `Hello from the spike\.`/);
    expect(parser.sawStop).toBe(true);
    // Four steps, added up.
    expect(parser.usage).toEqual({ inputTokens: 1709 + 240 + 301 + 198, outputTokens: 28 + 43 + 72 + 38, cacheReadTokens: 768 + 2304 + 2304 + 2560, cacheWriteTokens: 0, costUsd: 0 });
    expect(parser.finish(false)).toEqual([{ type: 'usage', ...parser.usage }, { type: 'final', text: parser.finalAnswer, isError: false }]);
  });

  it('edit files: the edit, and each command the level refused, never started', () => {
    const { events } = parse('edit-files');
    expect(events.filter((e) => e.type === 'file_edit')).toEqual([{ type: 'file_edit', path: '/Users/dev/demo/README.md' }]);
    const commands = events.filter((e) => e.type === 'command');
    expect(commands.map((c) => (c as { status: string }).status)).toEqual(['refused', 'refused', 'refused']);
    expect(commands[1]).toMatchObject({ command: 'git status', text: 'Blocked by configuration policy' });
  });

  it('a failing command keeps its exit code; a dropped connection is the run\'s error, retries carry nothing', () => {
    const { events, parser } = parse('exit-nonzero');
    expect(events.find((e) => e.type === 'command' && e.status === 'finished'))
      .toMatchObject({ exitCode: 128, output: expect.stringMatching(/^fatal: ambiguous argument 'no-such-branch'/) });
    expect(events.filter((e) => e.type === 'error')).toHaveLength(1);
    expect(parser.error).toMatchObject({ code: 'CODING_AGENT_FAILED', type: 'provider.transport', text: expect.stringMatching(/^ECONNRESET/) });
  });

  it('a long command: one finished command once it ends, nothing while it runs', () => {
    const { events } = parse('long-run');
    expect(events.filter((e) => e.type === 'command').map((e) => (e as { status: string }).status)).toEqual(['started', 'finished']);
    expect(events.find((e) => e.type === 'command' && e.status === 'finished')).toMatchObject({ command: 'sleep 52; echo slept', output: 'slept\n' });
  });

  it('an unknown model, and a provider OpenCode is not connected to: the unknown-model code', () => {
    expect(parse('unknown-model').parser.error).toMatchObject({ code: 'CODING_AGENT_MODEL_UNKNOWN', text: 'Model unavailable: opencode/no-such-model-9' });
    expect(parse('provider-not-connected').parser.error).toMatchObject({ code: 'CODING_AGENT_MODEL_UNKNOWN', text: 'Model unavailable: anthropic/claude-haiku-4-5' });
  });

  it("the free tier's limit: a failure that says so", () => {
    const { events } = parse('free-limit');
    expect(events).toEqual([{ type: 'error', code: 'CODING_AGENT_FAILED', text: expect.stringMatching(/^Free usage limit reached/) }]);
  });

  it('stopped: OpenCode prints nothing for the killed command', () => {
    expect(parse('stopped').events).toEqual([]);
  });

  it.each([
    ['an unknown event type', '{"type":"workspace_snapshot"}'],
    ['a line that is not JSON', 'Note: this line is not JSON'],
    ['JSON that is not an event', '[1,2]'],
    ['a text line without its part', '{"type":"text"}'],
    ['a tool line without its state', '{"type":"tool_use","part":{"tool":"read"}}'],
    ['a tool state it does not know', '{"type":"tool_use","part":{"tool":"read","state":{"status":"pending"}}}'],
  ])('rejects %s', (_label, line) => {
    expect(() => new OpenCodeParser(FOLDER).line(line)).toThrow(UnsupportedOutput);
  });

  it('a tool it has no name for is a plain tool event; a refused one is marked refused, a failed one failed', () => {
    const parser = new OpenCodeParser(FOLDER);
    const tool = (name: string, state: object) => JSON.stringify({ type: 'tool_use', part: { tool: name, id: 't', state } });
    expect(parser.line(tool('grep', { status: 'completed', input: { pattern: 'TODO' }, output: '' }))).toEqual([{ type: 'tool', status: 'used', tool: 'grep', text: 'TODO' }]);
    expect(parser.line(tool('webfetch', { status: 'error', input: {}, error: 'Blocked by configuration policy' }))).toEqual([{ type: 'tool', status: 'refused', tool: 'webfetch', text: 'Blocked by configuration policy' }]);
    expect(parser.line(tool('read', { status: 'error', input: {}, error: 'File not found' }))).toEqual([{ type: 'tool', status: 'failed', tool: 'read', text: 'File not found' }]);
    expect(parser.line(tool('shell', { status: 'error', input: { command: 'make' }, error: 'Command timed out' })))
      .toEqual([{ type: 'command', status: 'started', id: 't', command: 'make' }, { type: 'command', status: 'finished', id: 't', command: 'make', exitCode: 1, output: 'Command timed out' }]);
    const written = parser.line(tool('apply_patch', { status: 'completed', input: {}, output: 'ok', metadata: { metadata: { files: [{ file: 'a.ts' }, { file: '/abs/b.ts' }] } } }));
    expect(written).toEqual([{ type: 'file_edit', path: '/Users/dev/demo/a.ts' }, { type: 'file_edit', path: '/abs/b.ts' }]);
  });

  it('a long output is cut to the excerpt size', () => {
    const parser = new OpenCodeParser(FOLDER);
    const [, finished] = parser.line(JSON.stringify({ type: 'tool_use', part: { tool: 'shell', state: { status: 'completed', input: { command: 'yes' }, output: 'y'.repeat(5_000) } } })) as AgentEvent[];
    expect((finished as { output: string }).output.length).toBe(2_001);
  });

  it('no usage before a step ends; reasoning tokens count as output', () => {
    const parser = new OpenCodeParser(FOLDER);
    expect(parser.usage).toBeUndefined();
    expect(parser.finish(true)).toEqual([{ type: 'final', text: '', isError: true }]);
    parser.line(JSON.stringify({ type: 'step_finish', part: { reason: 'stop', cost: 0.01, tokens: { input: 10, output: 2, reasoning: 3, cache: { read: 4, write: 5 } } } }));
    expect(parser.usage).toEqual({ inputTokens: 10, outputTokens: 5, cacheReadTokens: 4, cacheWriteTokens: 5, costUsd: 0.01 });
  });
});
