import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { PLANTED_SECRET, TestHome } from '../../test/helpers/agentHome';
import { BuildStore } from '../store/buildStore';
import { claudeCodeReader } from './claudeCode';
import { codexReader } from './codex';
import { agentHomes } from '../agentHomes';
import { openCodeReader } from './opencode';
import { AgentConnections } from './service';
import { runStatusCommand } from './statusCommand';
import type { HarnessReader, LearnedTools } from './types';

const ALIVE = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(check: () => boolean, ms = 5_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return check();
}

describe("an agent's status command", () => {
  let home: TestHome;
  beforeEach(() => {
    home = new TestHome();
  });
  afterEach(() => home.cleanup());

  it('gives its output and exit code', async () => {
    const file = home.script('claude', 'echo "a: b - ✔ Connected"; echo "to stderr" >&2; exit 3');
    expect(await runStatusCommand(file, ['mcp', 'list'], { cwd: home.root, env: { PATH: '/usr/bin:/bin' } })).toEqual({ ok: true, output: expect.stringContaining('a: b - ✔ Connected'), code: 3 });
  });

  it('stops at the time limit, the whole process group with it, even what ignores SIGTERM', async () => {
    const pidFile = path.join(home.root, 'child.pid');
    const file = home.script('claude', `sh -c 'trap "" TERM; while true; do sleep 1; done' &\necho $! > ${pidFile}\nsleep 60`);
    const started = Date.now();
    expect(await runStatusCommand(file, [], { cwd: home.root, env: { PATH: '/usr/bin:/bin' }, limitMs: 500, graceMs: 200 })).toEqual({ ok: false, reason: 'timed_out' });
    expect(Date.now() - started).toBeLessThan(5_000);
    await until(() => fs.existsSync(pidFile));
    const child = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(await until(() => !ALIVE(child))).toBe(true);
  });

  it('ends what it left behind once it exits, and gives what it printed', async () => {
    const pidFile = path.join(home.root, 'left.pid');
    const file = home.script('claude', `sleep 60 >/dev/null 2>&1 &\necho $! > ${pidFile}\necho "done: x - ✔ Connected"`);
    expect(await runStatusCommand(file, [], { cwd: home.root, env: { PATH: '/usr/bin:/bin' }, graceMs: 100 })).toEqual({ ok: true, output: expect.stringContaining('done'), code: 0 });
    await until(() => fs.existsSync(pidFile));
    expect(await until(() => !ALIVE(Number(fs.readFileSync(pidFile, 'utf8'))))).toBe(true);
  });

  it("fails when it can't start or prints too much", async () => {
    expect(await runStatusCommand(path.join(home.root, 'missing'), [], { cwd: home.root, env: {} })).toEqual({ ok: false, reason: 'failed' });
    const file = home.script('claude', 'yes x');
    expect(await runStatusCommand(file, [], { cwd: home.root, env: { PATH: '/usr/bin:/bin' }, maxOutput: 10_000 })).toEqual({ ok: false, reason: 'failed' });
  });
});

describe('the connections of every coding agent on this Mac (UA-943)', () => {
  let home: TestHome;
  let store: BuildStore;
  let repo: string;
  const bins: Partial<Record<string, string>> = {};

  beforeEach(() => {
    home = new TestHome();
    repo = home.dir('repo');
    store = new BuildStore(path.join(home.dir('app'), 'index.sqlite'));
    for (const key of Object.keys(bins)) delete bins[key];
  });
  afterEach(() => {
    store.close();
    home.cleanup();
  });

  let learned: LearnedTools = {};
  const learnedFile = { read: () => learned, write: (value: LearnedTools) => { learned = value; } };
  beforeEach(() => {
    learned = {};
  });

  function service(options: { limitMs?: number; cacheMs?: number; now?: () => number } = {}) {
    const homes = agentHomes({}, home.root);
    const readers: HarnessReader[] = [claudeCodeReader(homes, path.join(home.root, 'managed')), codexReader(homes), openCodeReader(homes)];
    return new AgentConnections({
      readers,
      locate: async (reader) => ({ file: bins[reader.harness] ?? null, searchPath: '/usr/bin:/bin' }),
      env: (reader, searchPath) => ({ PATH: searchPath, HOME: home.root }),
      folders: () => [repo],
      changes: store,
      learned: learnedFile,
      statusLimitMs: options.limitMs ?? 10_000,
      ...(options.cacheMs !== undefined && { cacheMs: options.cacheMs }),
      ...(options.now && { now: options.now }),
    });
  }

  function seedClaude(listBody = `if [ "$PWD" = "${repo}" ]; then echo "linear: https://mcp.linear.app/mcp (HTTP) - ! Needs authentication"; fi\necho "grafana: docker run - ✔ Connected"\necho "claude.ai Gmail: https://gmail.example - ✔ Connected"`) {
    home.file('.claude.json', {
      mcpServers: { grafana: { type: 'stdio', command: 'docker', args: ['run'], env: { GRAFANA_TOKEN: PLANTED_SECRET } } },
      projects: { [repo]: { mcpServers: { linear: { type: 'http', url: 'https://mcp.linear.app/mcp' } } } },
    });
    bins['claude-code'] = home.script('claude', `echo "$@" >> ${path.join(home.root, 'claude.calls')}\n${listBody}`);
  }

  const calls = () => (fs.existsSync(path.join(home.root, 'claude.calls')) ? fs.readFileSync(path.join(home.root, 'claude.calls'), 'utf8').trim().split('\n') : []);

  it('lists each installed agent, with every connection on by default and its status from the agent; an agent not installed has no group', async () => {
    seedClaude();
    const listing = await service().list('local');
    expect(listing.map((h) => h.harness)).toEqual(['claude-code']);
    const [claude] = listing;
    expect(claude).toMatchObject({ name: 'Claude Code' });
    expect(claude.error).toBeUndefined();
    expect(claude.statusError).toBeUndefined();
    expect(claude.connections.map(({ name, status, on, holder, kind }) => ({ name, status, on, holder, kind }))).toEqual([
      { name: 'grafana', status: 'connected', on: true, holder: 'claude-code', kind: 'mac' },
      { name: 'linear', status: 'needs_sign_in', on: true, holder: 'claude-code', kind: 'remote' },
      { name: 'claude.ai Gmail', status: 'connected', on: true, holder: 'claude-code', kind: 'account' },
    ]);
  });

  it("never puts a variable's value in what it lists", async () => {
    seedClaude();
    bins.codex = home.script('codex', `echo '[{"name":"c","enabled":true,"transport":{"env":{"T":"${PLANTED_SECRET}"}},"auth_status":"unsupported"}]'`);
    home.file('.codex/config.toml', `[mcp_servers.c]\ncommand = "x"\nenv = { T = "${PLANTED_SECRET}" }\n`);
    const listing = await service().list('local');
    expect(listing.map((h) => h.harness)).toEqual(['claude-code', 'codex']);
    expect(JSON.stringify(listing)).not.toContain(PLANTED_SECRET);
  });

  it("keeps working for the other agents when one agent's files are malformed", async () => {
    seedClaude();
    home.file('.claude.json', '{ broken');
    bins.codex = home.script('codex', 'echo "[]"');
    home.file('.codex/config.toml', '[mcp_servers.c]\nurl = "https://c.example"\n');
    const [claude, codex] = await service().list('local');
    expect(claude.error).toBe('AGENT_CONNECTIONS_FILE_UNREADABLE');
    expect(codex.error).toBeUndefined();
    expect(codex.connections.map((c) => c.name)).toEqual(['c']);
  });

  it("says so when the agent's status command fails or hangs, and keeps the connections not checked", async () => {
    seedClaude('exit 1');
    const failed = await service().list('local');
    expect(failed[0].statusError).toBeUndefined();
    expect(failed[0].connections.every((c) => c.status === 'not_checked')).toBe(true);
    seedClaude('sleep 30');
    const hung = await service({ limitMs: 300 }).list('local');
    expect(hung[0].statusError).toBe('AGENT_CONNECTIONS_STATUS_TIMED_OUT');
    expect(hung[0].connections.map((c) => c.status)).toEqual(['not_checked', 'not_checked']);
  });

  it('asks the agent again only after a while, or when asked to', async () => {
    seedClaude();
    let now = 1_000;
    const connections = service({ cacheMs: 60_000, now: () => now });
    await connections.list('local');
    const first = calls().length;
    expect(first).toBe(2);
    await connections.list('local');
    expect(calls().length).toBe(first);
    await connections.list('local', { refresh: true });
    expect(calls().length).toBe(first * 2);
    now += 61_000;
    await connections.list('local');
    expect(calls().length).toBe(first * 3);
  });

  it('answers lists asked while a status run is under way from that run, refreshed or not', async () => {
    seedClaude(`sleep 1\necho "grafana: docker run - ✔ Connected"`);
    const connections = service({ cacheMs: 0 });
    const lists = await Promise.all([connections.list('local'), connections.list('local', { refresh: true }), connections.list('local', { refresh: true })]);
    expect(lists.map((l) => l[0].connections[0].status)).toEqual(['connected', 'connected', 'connected']);
    expect(calls().length).toBe(2);
  });

  it('turns a connection off for this partition only, keeps only that change, and on again leaves nothing', async () => {
    seedClaude();
    const connections = service();
    const grafana = (await connections.list('local'))[0].connections.find((c) => c.name === 'grafana')!;
    expect(await connections.setOn('local', grafana.id, false)).toEqual({ id: grafana.id, on: false });
    expect(store.agentConnectionChanges('local')).toEqual([{ connectionId: grafana.id, off: true, permissions: {}, updatedAt: expect.any(String) }]);
    expect((await connections.list('local'))[0].connections.find((c) => c.id === grafana.id)!.on).toBe(false);
    expect((await connections.list('cus_other'))[0].connections.find((c) => c.id === grafana.id)!.on).toBe(true);
    expect(store.agentConnectionChanges('cus_other')).toEqual([]);
    await connections.setOn('local', grafana.id, true);
    expect(store.agentConnectionChanges('local')).toEqual([]);
  });

  it('turns off an account connector that only the status command names', async () => {
    seedClaude();
    const connections = service();
    const gmail = (await connections.list('local'))[0].connections.find((c) => c.kind === 'account')!;
    await expect(connections.setOn('local', gmail.id, false)).resolves.toEqual({ id: gmail.id, on: false });
  });

  it("starts a run with what was turned off in the run's own partition, by the names the agent knows, and another account's changes never reach it", async () => {
    seedClaude();
    const connections = service();
    const [claude] = await connections.list('cus_a');
    const grafana = claude.connections.find((c) => c.name === 'grafana')!;
    const gmail = claude.connections.find((c) => c.kind === 'account')!;
    await connections.setOn('cus_a', grafana.id, false);
    await connections.setOn('cus_a', gmail.id, false);
    expect(connections.forRun('cus_a', 'claude-code', home.root)).toEqual({ deniedServerNames: ['grafana', 'claude.ai Gmail'], chrome: false, folderTrusted: false, allowedTools: [], disallowedTools: [] });
    expect(connections.forRun('cus_b', 'claude-code', home.root)).toEqual({ deniedServerNames: [], chrome: false, folderTrusted: false, allowedTools: [], disallowedTools: [] });
    await connections.setOn('cus_a', grafana.id, true);
    expect(connections.forRun('cus_a', 'claude-code', home.root)!.deniedServerNames).toEqual(['claude.ai Gmail']);
    expect(connections.forRun('cus_a', 'codex', home.root)).toBeUndefined();
  });

  it("starts a run with the Allow and Off of the run's own partition; another account's never reach it (UA-957)", async () => {
    seedClaude();
    const connections = service();
    const grafana = (await connections.list('cus_a'))[0].connections.find((c) => c.name === 'grafana')!;
    await connections.setPermission('cus_a', grafana.id, 'search_dashboards', 'allow');
    await connections.setPermission('cus_a', grafana.id, 'update_dashboard', 'off');
    expect(connections.forRun('cus_a', 'claude-code', home.root)).toMatchObject({ allowedTools: ['mcp__grafana__search_dashboards'], disallowedTools: ['mcp__grafana__update_dashboard'] });
    expect(connections.forRun('cus_b', 'claude-code', home.root)).toMatchObject({ allowedTools: [], disallowedTools: [] });
    await connections.setOn('cus_a', grafana.id, false);
    expect(connections.forRun('cus_a', 'claude-code', home.root)).toMatchObject({ deniedServerNames: ['grafana'], allowedTools: [], disallowedTools: [] });
  });

  it("shows each connection the tools a run loaded for it, by Claude Code's names, and keeps no other names (P-UA-57)", async () => {
    seedClaude();
    const connections = service();
    connections.learnTools('claude-code', [
      'mcp__grafana__search_dashboards', 'mcp__grafana__update_dashboard', 'mcp__claude_ai_Gmail__send_email',
      'mcp__unbiase__approval_prompt', 'Bash', 'mcp__bad__a,b', 'mcp__x__', `mcp__grafana__${'t'.repeat(200)}`,
    ]);
    connections.learnTools('codex', ['mcp__grafana__nope']);
    const [claude] = await connections.list('local');
    expect(claude.connections.find((c) => c.name === 'grafana')!.tools).toEqual([{ name: 'search_dashboards' }, { name: 'update_dashboard' }]);
    expect(claude.connections.find((c) => c.kind === 'account')!.tools).toEqual([{ name: 'send_email' }]);
    expect(JSON.stringify(learned)).not.toMatch(/Bash|a,b|nope|t{129}/);
    // A run without the server leaves its list as it was; one with it replaces the list.
    connections.learnTools('claude-code', ['mcp__claude_ai_Gmail__list_messages']);
    const [again] = await connections.list('local');
    expect(again.connections.find((c) => c.name === 'grafana')!.tools).toHaveLength(2);
    expect(again.connections.find((c) => c.kind === 'account')!.tools).toEqual([{ name: 'list_messages' }]);
  });

  it('refuses an id no agent holds, and anything but on or off, keeping nothing', async () => {
    seedClaude();
    const connections = service();
    await connections.list('local');
    for (const id of ['claude-code:user:not-there', 'codex:user:grafana', '', 42, null, { id: 'claude-code:user:grafana' }, 'x'.repeat(2_000)]) {
      await expect(connections.setOn('local', id, false)).rejects.toMatchObject({ code: 'AGENT_CONNECTION_NOT_FOUND' });
    }
    await expect(connections.setOn('local', 'claude-code:user:grafana', 'off')).rejects.toThrow('Say on or off.');
    expect(store.agentConnectionChanges('local')).toEqual([]);
  });

  it("keeps one tool's permission for this partition only, beside the switch, and null takes it back", async () => {
    seedClaude();
    const connections = service();
    const grafana = (await connections.list('local'))[0].connections.find((c) => c.name === 'grafana')!;
    expect(await connections.setPermission('local', grafana.id, 'search_dashboards', 'off')).toEqual({ id: grafana.id, tool: 'search_dashboards', permission: 'off' });
    await connections.setOn('local', grafana.id, false);
    expect(store.agentConnectionChanges('local')).toEqual([{ connectionId: grafana.id, off: true, permissions: { search_dashboards: 'off' }, updatedAt: expect.any(String) }]);
    expect((await connections.list('local'))[0].connections.find((c) => c.id === grafana.id)!.permissions).toEqual({ search_dashboards: 'off' });
    expect((await connections.list('cus_other'))[0].connections.find((c) => c.id === grafana.id)!.permissions).toEqual({});
    await connections.setOn('local', grafana.id, true);
    await connections.setPermission('local', grafana.id, 'search_dashboards', null);
    expect(store.agentConnectionChanges('local')).toEqual([]);
  });

  it('refuses a permission for an id no agent holds, a tool name MCP does not allow, or any other permission, keeping nothing', async () => {
    seedClaude();
    const connections = service();
    await connections.list('local');
    await expect(connections.setPermission('local', 'claude-code:user:not-there', 'search', 'ask')).rejects.toMatchObject({ code: 'AGENT_CONNECTION_NOT_FOUND' });
    for (const tool of ['', 'two words', '/etc/passwd', 'x'.repeat(129), 42, null]) {
      await expect(connections.setPermission('local', 'claude-code:user:grafana', tool, 'ask')).rejects.toThrow('Not a tool name.');
    }
    for (const permission of ['always', 'Allow', false, undefined]) {
      await expect(connections.setPermission('local', 'claude-code:user:grafana', 'search', permission)).rejects.toThrow('Say allow, ask or off.');
    }
    expect(store.agentConnectionChanges('local')).toEqual([]);
  });

  it("refuses a connection of an agent that isn't installed", async () => {
    home.file('.codex/config.toml', '[mcp_servers.c]\nurl = "https://c.example"\n');
    await expect(service().setOn('local', 'codex:user:c', false)).rejects.toMatchObject({ code: 'AGENT_CONNECTION_NOT_FOUND' });
  });

  it('runs the real status command of a fake agent that prints the recorded list', async () => {
    seedClaude();
    const listing = await service().list('local');
    expect(calls().sort()).toEqual(['mcp list', 'mcp list']);
    expect(listing[0].connections.length).toBe(3);
    expect(execFileSync('/bin/cat', [path.join(home.root, 'claude.calls')]).toString()).not.toContain(PLANTED_SECRET);
  });
});
