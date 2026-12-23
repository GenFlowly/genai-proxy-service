import childProcess, { ChildProcess } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { describeConformance } from '../../../test/adapters/conformance';
import { FAKE_CLI_ENV, FAKE_CLI_PATH, fixturePath } from '../../../test/fake-cli/fakeCli';
import { alive, gone, pidWritten, recordPsRuns } from '../../../test/processes';
import { commandCacheEnv } from '../commandRules';
import { AgentEvent, PERMISSION_LEVELS } from '../types';
import { clientEnv, createOpenCodeAdapter, FORBIDDEN_FLAGS, LEVEL_AGENTS, LEVEL_BLOCKED, LEVEL_DETAILS, LEVEL_FLAGS, LEVEL_NOTES, LEVEL_TOOLS, networkEnv, RUN_FOLDER_PREFIX, runConfig, runEnv, SESSION_TITLE, sweepRunFolders } from './index';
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
    // OpenCode prints a command once it has ended, never while it runs.
    reportsRunningCommand: false,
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

  it("runs headless as a client of the run's own server, JSON out, archived, as the level's agent, with the prompt after --", () => {
    const args = adapter.args({ prompt: '-p looks like a flag', folder: '/tmp', level: 'edit', model: 'opencode/big-pickle' });
    expect(args).toEqual(['run', '--server', 'http://127.0.0.1:<port>', '--format', 'json', '--archived', '--title', SESSION_TITLE,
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

  it('gives the levels exactly these tools: only Edit files and run commands has the shell', () => {
    expect(LEVEL_TOOLS).toEqual({
      read: ['read', 'grep', 'glob'],
      edit: ['read', 'grep', 'glob', 'edit'],
      edit_and_run: ['read', 'grep', 'glob', 'edit', 'shell'],
    });
  });

  it('offers all three levels, in its own words for the run dialog and for the agent (UA-215)', () => {
    const adapter = createOpenCodeAdapter({ isPackaged: true });
    expect(adapter.levels).toBeUndefined();
    expect(adapter.levelsNote).toBeUndefined();
    expect(adapter.levelDetails).toBe(LEVEL_DETAILS);
    expect(LEVEL_DETAILS.edit_and_run).toBe("It edits files and runs commands, such as tests. Commands can change files only in the folder (not its .git folder) and connect only to package registries, GitHub and OpenCode's model service; they can read files elsewhere on this Mac, except personal and credential folders.");
    expect(LEVEL_DETAILS.edit).toMatch(/\(not its \.git folder\)\. It runs no commands\.$/);
    expect(LEVEL_NOTES.edit_and_run).toMatch(/connect only to package registries, GitHub and OpenCode's model service/);
  });

  it.each(PERMISSION_LEVELS)('%s: policies block what the level must never do, and saved approvals', (level) => {
    expect(config(level).policies).toEqual([
      ...LEVEL_BLOCKED[level].map((action) => ({ action: 'tool.use', resource: `${action}:*`, effect: 'deny' })),
      { action: 'experimental.permission.save', resource: '*', effect: 'deny' },
    ]);
    expect(LEVEL_BLOCKED.read).toEqual(['edit', 'shell', 'external_directory']);
    expect(LEVEL_BLOCKED.edit).toEqual(['shell', 'external_directory']);
    expect(LEVEL_BLOCKED.edit_and_run).toEqual(['external_directory']);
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
    const env = runEnv('/run', { a: 1 });
    expect(env).toEqual({
      OPENCODE_CONFIG_DIR: '/run/config',
      XDG_DATA_HOME: '/run/data',
      XDG_STATE_HOME: '/run/state',
      XDG_CACHE_HOME: '/run/cache',
      TMPDIR: '/run/tmp',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1',
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      OPENCODE_CONFIG_CONTENT: '{"a":1}',
    });
  });

  it('gives the client a home of its own, and none of the config', () => {
    expect(clientEnv('/run')).toEqual({
      OPENCODE_CONFIG_DIR: '/run/client/config', XDG_DATA_HOME: '/run/client/data', XDG_STATE_HOME: '/run/client/state', XDG_CACHE_HOME: '/run/client/cache', TMPDIR: '/run/client/tmp',
      OPENCODE_DISABLE_PROJECT_CONFIG: '1', OPENCODE_DISABLE_CLAUDE_CODE: '1', OPENCODE_DISABLE_AUTOUPDATE: '1',
    });
  });

  it("sends the server and its commands to the network through the run's proxy, with the commands' caches and no ~/.npmrc", () => {
    const proxy = 'http://127.0.0.1:41001';
    expect(networkEnv(proxy, '/Users/someone')).toEqual({
      HTTPS_PROXY: proxy, https_proxy: proxy, HTTP_PROXY: proxy, http_proxy: proxy, ALL_PROXY: proxy, all_proxy: proxy,
      ...commandCacheEnv('/Users/someone'),
    });
    expect(commandCacheEnv('/Users/someone')).toMatchObject({ NPM_CONFIG_USERCONFIG: '/dev/null' });
  });
});

describe("OpenCode: its models (UA-561)", () => {
  const saved = { ...process.env };
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-models-')); });
  afterEach(() => {
    process.env = { ...saved };
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('lists its own free models with `opencode models --standalone`, once in a while', async () => {
    const file = path.join(dir, 'opencode');
    const calls = path.join(dir, 'calls');
    fs.writeFileSync(file, `#!/usr/bin/env node
require('fs').appendFileSync(${JSON.stringify(calls)}, process.argv.slice(2).join(' ') + '\\n');
process.stdout.write('opencode/big-pickle\\nanthropic/claude-x\\n');
`, { mode: 0o755 });
    process.env.GENFLOWLY_CLI_PATH_OPENCODE = file;
    const adapter = createOpenCodeAdapter({ isPackaged: false });
    expect(await adapter.models!()).toEqual({ models: [{ id: 'opencode/big-pickle', name: 'Big Pickle' }] });
    expect(await adapter.models!()).toEqual({ models: [{ id: 'opencode/big-pickle', name: 'Big Pickle' }] });
    expect(fs.readFileSync(calls, 'utf8')).toBe('models --standalone\n');
  });

  it('has none when OpenCode is not on this Mac', async () => {
    process.env.GENFLOWLY_CLI_PATH_OPENCODE = path.join(dir, 'missing');
    expect(await createOpenCodeAdapter({ isPackaged: false }).models!()).toBeNull();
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

  /**
   * A stand-in OpenCode: as the server it runs `asServer` (JavaScript, in its sandbox, cwd the
   * folder) and then serves as the fake CLI does; as the client it prints `asClient`'s result as
   * the run's answer, an OpenCode text line.
   */
  const standIn = (asServer: string, asClient: string) => {
    const file = path.join(folder, 'stand-in.js');
    fs.writeFileSync(file, `#!/usr/bin/env node
const fs = require('fs');
if (process.argv[2] === 'serve') {
  (async () => { ${asServer} })().then(() => require(${JSON.stringify(FAKE_CLI_PATH)}));
} else {
  const text = (() => { ${asClient} })();
  process.stdout.write(JSON.stringify({ type: 'text', part: { type: 'text', text } }) + '\\n');
}
`, { mode: 0o755 });
    process.env.GENFLOWLY_CLI_PATH_OPENCODE = file;
  };
  const runToEnd = async (level: (typeof PERMISSION_LEVELS)[number], more: { model?: string | null; prompt?: string } = {}) => {
    const run = await createOpenCodeAdapter({ isPackaged: false, tempDir: temp }).start({ prompt: more.prompt ?? 'p', folder, level, model: more.model });
    const events: AgentEvent[] = [];
    for await (const event of run.events) events.push(event);
    return { events, result: await run.result };
  };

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

  it("gives OpenCode's server and client only PATH, the basics and our settings: no token or vendor key of ours", async () => {
    standIn(`fs.writeFileSync('server-env.json', JSON.stringify(process.env));`, 'return Object.keys(process.env).sort().join(" ");');
    process.env[['GENFLOWLY', 'TEST', 'TOKEN'].join('_')] = 'planted';
    process.env.ANTHROPIC_API_KEY = ['also', 'not', 'passed'].join('-');
    process.env.OPENAI_API_KEY = ['not', 'ours', 'either'].join('-');
    const { result } = await runToEnd('edit', { model: 'opencode/big-pickle' });
    const server = JSON.parse(fs.readFileSync(path.join(folder, 'server-env.json'), 'utf8')) as Record<string, string>;
    const client = result.finalAnswer!.split(' ');
    const basics = ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME',
      'OPENCODE_CONFIG_DIR', 'OPENCODE_DISABLE_PROJECT_CONFIG', 'OPENCODE_DISABLE_CLAUDE_CODE', 'OPENCODE_DISABLE_AUTOUPDATE', 'OPENCODE_PASSWORD',
      // What macOS and node add of their own.
      '__CF_USER_TEXT_ENCODING'];
    const network = ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy', ...Object.keys(commandCacheEnv('/x'))];
    expect(Object.keys(server).filter((name) => ![...basics, ...network, 'OPENCODE_CONFIG_CONTENT'].includes(name))).toEqual([]);
    expect(client.filter((name) => !basics.includes(name))).toEqual([]);
    // The server has our config and the proxy; the client neither, only the server's password.
    expect(Object.keys(server)).toEqual(expect.arrayContaining(['OPENCODE_CONFIG_CONTENT', 'HTTPS_PROXY', 'OPENCODE_PASSWORD']));
    expect(client).toEqual(expect.arrayContaining(['OPENCODE_PASSWORD']));
    expect(client).not.toContain('OPENCODE_CONFIG_CONTENT');
    expect(server.OPENCODE_PASSWORD).toMatch(/^[\w-]{43}$/);
    const written = JSON.parse(server.OPENCODE_CONFIG_CONTENT);
    expect(written.default_agent).toBe('unbiase-edit');
    expect(written.agents['unbiase-edit'].permissions[0]).toEqual({ action: '*', resource: '*', effect: 'deny' });
  });

  it("the model reaches the command line; a blank model leaves OpenCode's default", async () => {
    standIn('', 'return JSON.stringify(process.argv.slice(2));');
    for (const model of ['opencode/hy4-flash-free', null]) {
      const got = JSON.parse((await runToEnd('edit', { model, prompt: 'Do it.' })).result.finalAnswer!) as string[];
      if (model) expect(got.slice(got.indexOf('--model'), got.indexOf('--model') + 2)).toEqual(['--model', model]);
      else expect(got).not.toContain('--model');
      expect(got.slice(-2)).toEqual(['--', 'Do it.']);
    }
  });

  it('runs the server and the client each in its own sandbox, the client told where the server is', async () => {
    standIn(`fs.writeFileSync('server-argv.json', JSON.stringify(process.argv.slice(2)));`, 'return JSON.stringify(process.argv.slice(2));');
    const run = await createOpenCodeAdapter({ isPackaged: false, tempDir: temp }).start({ prompt: 'p', folder, level: 'edit' });
    const [runDir] = fs.readdirSync(temp);
    const profile = fs.readFileSync(path.join(temp, runDir, 'opencode.sb'), 'utf8');
    const client = fs.readFileSync(path.join(temp, runDir, 'client.sb'), 'utf8');
    for await (const event of run.events) void event;
    const result = await run.result;
    const server = JSON.parse(fs.readFileSync(path.join(folder, 'server-argv.json'), 'utf8')) as string[];
    expect(server.slice(0, 3)).toEqual(['serve', '--stdio', '--port']);
    const port = server[3];
    expect(JSON.parse(result.finalAnswer!).slice(0, 3)).toEqual(['run', '--server', `http://127.0.0.1:${port}`]);
    expect(profile).toContain(`(subpath ${JSON.stringify(folder)})`);
    expect(profile).toContain(`(local ip "localhost:${port}")`);
    expect(profile).toMatch(/\(remote ip "localhost:\d+"\)/);
    expect(profile).not.toContain(`(remote ip "localhost:${port}")`);
    expect(client).toContain(`(allow network-outbound (remote ip "localhost:${port}"))`);
  });

  it("Edit files and run commands: the agent gets the shell, and the network only through the run's proxy, closed after the run", async () => {
    // As the server: the proxy it was given lets a registry's name through and refuses any other.
    standIn(`
      const url = new URL(process.env.HTTPS_PROXY);
      const ask = (target) => new Promise((resolve) => {
        const s = require('net').connect(Number(url.port), url.hostname, () => s.write('CONNECT ' + target + ' HTTP/1.1\\r\\n\\r\\n'));
        s.once('data', (d) => { resolve(String(d).split('\\r\\n')[0]); s.destroy(); });
        s.on('error', (e) => resolve('ERR ' + e.code));
      });
      fs.writeFileSync('proxy.json', JSON.stringify({ url: url.href, other: await ask('example.com:443'), local: await ask('127.0.0.1:8083') }));`, 'return "done";');
    const { result } = await runToEnd('edit_and_run');
    expect(result.status).toBe('finished');
    const seen = JSON.parse(fs.readFileSync(path.join(folder, 'proxy.json'), 'utf8'));
    expect(seen).toMatchObject({ other: 'HTTP/1.1 403 Forbidden', local: 'HTTP/1.1 403 Forbidden' });
    const port = Number(new URL(seen.url).port);
    await expect(new Promise((resolve, reject) => net.connect(port, '127.0.0.1', () => resolve('open')).on('error', reject))).rejects.toThrow(/ECONNREFUSED/);
    expect(runConfig({ level: 'edit_and_run', notesFile: 'n' })).toMatchObject({ agents: { 'unbiase-edit-and-run': { permissions: expect.arrayContaining([{ action: 'shell', resource: '*', effect: 'allow' }]) } } });
    expect(runConfig({ level: 'edit', notesFile: 'n' }).instructions).toEqual(['n']);
    expect(runConfig({ level: 'edit', notesFile: 'n', contextFile: '/run/context.md' }).instructions).toEqual(['n', '/run/context.md']);
    expect(runConfig({ level: 'edit', notesFile: 'n', folderInstructions: '/repo/AGENTS.md', contextFile: '/run/context.md' }).instructions).toEqual(['n', '/repo/AGENTS.md', '/run/context.md']);
    expect(runConfig({ level: 'edit', notesFile: 'n', folderInstructions: '/repo/AGENTS.md', instructionsFile: '/run/instructions.md', contextFile: '/run/context.md' }).instructions)
      .toEqual(['n', '/repo/AGENTS.md', '/run/instructions.md', '/run/context.md']);
    expect(runConfig({ level: 'edit', notesFile: 'n', instructionsFile: '/run/instructions.md' }).instructions).toEqual(['n', '/run/instructions.md']);
    const withSkills = runConfig({ level: 'read', notesFile: 'n', skills: { dir: '/run/plugin/skills', names: ['probe', 'other'] } }) as { skills?: string[]; agents: Record<string, { permissions: { action: string; resource: string; effect: string }[] }> };
    expect(withSkills.skills).toEqual(['/run/plugin/skills']);
    expect(withSkills.agents['unbiase-read'].permissions).toEqual(expect.arrayContaining([{ action: 'skill', resource: 'probe', effect: 'allow' }, { action: 'skill', resource: 'other', effect: 'allow' }]));
    expect(runConfig({ level: 'read', notesFile: 'n' })).not.toHaveProperty('skills');
    expect(fs.readdirSync(temp)).toEqual([]);
  });

  it("a server that ends before it's ready, or says it listens elsewhere: the run fails, saying so, and leaves nothing", async () => {
    for (const asServer of ['process.exit(3);', `process.stdout.write(JSON.stringify({ url: 'http://127.0.0.1:1' }) + '\\n'); await new Promise((r) => setTimeout(r, 60000));`]) {
      standIn(asServer, 'return "never";');
      const { events, result } = await runToEnd('edit');
      expect(result).toMatchObject({ status: 'failed', error: { code: 'CODING_AGENT_FAILED', params: { reason: 'server_not_ready' } } });
      expect(events).toEqual([{ type: 'error', code: 'CODING_AGENT_FAILED', text: expect.stringMatching(/^OpenCode stopped with an error: OpenCode's server (ended before it was ready|didn't say it listens at)/) }]);
      expect(fs.readdirSync(temp)).toEqual([]);
    }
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
    standIn('', 'return "done";');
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
    const lookups = recordPsRuns();
    try {
      const run = await createOpenCodeAdapter({ isPackaged: false, passEnv: ['FAKE_CLI_FIXTURE'], tempDir: temp }).start({ prompt: 'p', folder, level: 'read' });
      const child = await pidWritten(path.join(folder, 'child.pid'));
      expect(alive(child)).toBe(true);
      const started = Date.now();
      await run.stop();
      const stopped = Date.now();
      // The grace before SIGKILL and a moment; the process lookups' time is the system's.
      expect(stopped - started - lookups.during(started, stopped)).toBeLessThan(2_000);
      expect(await gone(child)).toBe(true);
      expect((await run.result).status).toBe('stopped');
    } finally {
      lookups.restore();
    }
  }, 30_000);

  it('stop: OpenCode and its server are frozen while a ps begun after the stop is read, then sent SIGTERM and let go on', async () => {
    const fixture = path.join(folder, 'tree.jsonl');
    fs.writeFileSync(fixture, [{ spawnChild: { pidFile: 'child.pid', detached: true } }, { sleepMs: 60_000 }].map((s) => JSON.stringify(s)).join('\n'));
    process.env.FAKE_CLI_FIXTURE = fixture;
    const run = await createOpenCodeAdapter({ isPackaged: false, passEnv: ['FAKE_CLI_FIXTURE'], tempDir: temp }).start({ prompt: 'p', folder, level: 'read' });
    const child = await pidWritten(path.join(folder, 'child.pid'));
    // The signals sent and the ps runs begun, in order.
    const steps: string[] = [];
    const kill = process.kill.bind(process);
    const execFile = childProcess.execFile as (...args: unknown[]) => ChildProcess;
    const signals = jest.spyOn(process, 'kill').mockImplementation((pid: number, signal?: string | number) => {
      steps.push(`${signal} ${pid}`);
      return kill(pid, signal);
    });
    const lookups = jest.spyOn(childProcess, 'execFile').mockImplementation(((...args: unknown[]) => {
      if (args[0] === '/bin/ps') steps.push('ps');
      return execFile(...args);
    }) as typeof childProcess.execFile);
    try {
      await run.stop();
      expect((await run.result).status).toBe('stopped');
    } finally {
      signals.mockRestore();
      lookups.mockRestore();
    }
    const groups = steps.filter((step) => step.startsWith('SIGSTOP')).map((step) => step.split(' ')[1]);
    expect(groups).toHaveLength(2);
    const scanned = steps.indexOf('ps', steps.indexOf(`SIGSTOP ${groups[1]}`));
    expect(scanned).toBeGreaterThan(-1);
    for (const group of groups) {
      expect(steps.indexOf(`SIGTERM ${group}`)).toBeGreaterThan(scanned);
      expect(steps.indexOf(`SIGCONT ${group}`)).toBeGreaterThan(steps.indexOf(`SIGTERM ${group}`));
    }
    expect(await gone(child)).toBe(true);
  }, 30_000);

  it('a child left running in a group of its own ends with the run when OpenCode ends by itself', async () => {
    const fixture = path.join(folder, 'leftover.jsonl');
    fs.writeFileSync(fixture, [{ spawnChild: { pidFile: 'left.pid', detached: true } }, { sleepMs: 1_500 }, { exit: 0 }].map((s) => JSON.stringify(s)).join('\n'));
    process.env.FAKE_CLI_FIXTURE = fixture;
    const run = await createOpenCodeAdapter({ isPackaged: false, passEnv: ['FAKE_CLI_FIXTURE'], tempDir: temp }).start({ prompt: 'p', folder, level: 'read' });
    for await (const event of run.events) void event;
    await run.result;
    expect(await gone(Number(fs.readFileSync(path.join(folder, 'left.pid'), 'utf8')))).toBe(true);
  }, 30_000);
});

describe('OpenCode: asking the person (UA-490)', () => {
  /** A recorded tool line, re-addressed to our ask_user tool with the given input and output. */
  const askLine = (input: object, output: string, error?: string) => {
    const recorded = lines('mcp-recorded').find((line) => line.includes('fake-local_secret_present'))!;
    const event = JSON.parse(recorded);
    event.part.tool = 'unbiase_ask_user';
    event.part.state = { ...event.part.state, input, output, ...(error && { status: 'error', error }) };
    return JSON.stringify(event);
  };
  const servers = [{ name: 'unbiase', kind: 'app' as const, command: 'relay', args: ['s0.sock'] }];
  const questions = [{ question: 'Which file?', options: [{ label: 'README.md' }, { label: 'greet.js' }] }, { question: 'Which style?' }];

  it('an ask_user call shows as the questions asked and answered, with the answers alone', () => {
    const parser = new OpenCodeParser(FOLDER, servers);
    expect(parser.line(askLine({ questions }, 'The person answered: "Which file?" = "greet.js"; "Which style?" = "short".'))).toEqual([
      { type: 'question', status: 'asked', text: 'Which file? · Which style?' },
      { type: 'question', status: 'answered', text: 'Which file? · Which style?', answer: 'greet.js, short' },
    ]);
  });

  it("a question the person didn't answer keeps the reason", () => {
    const parser = new OpenCodeParser(FOLDER, servers);
    const events = parser.line(askLine({ questions }, "The person didn't answer: the run ended."));
    expect(events[1]).toMatchObject({ type: 'question', status: 'answered', answer: "The person didn't answer: the run ended." });
  });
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
