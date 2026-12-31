import fs from 'fs';
import os from 'os';
import path from 'path';
import { FAKE_CLI_ENV, FAKE_CLI_PATH, fixturePath, runFakeCli } from '../../../test/fake-cli/fakeCli';
import type { AgentConnectionsForRun, AgentEvent, McpStdioServer, PermissionLevel, StartOptions } from '../types';
import { claudeCodeConnections, claudeJsonPath, folderTrusted } from './connections';
import { APPROVAL_TOOL_BLOCKED, createClaudeCodeAdapter, guardedPathRules, LEVEL_FLAGS, LEVEL_NOTES, MCP_CONFIG_FILE, mcpConfig, protectedFileRules } from './index';

/** A Mac whose Claude Code has a list entry, a folder's entry, a checked-in `.mcp.json` server, a plugin's server and an account connector. */
const PERSON = [
  { name: 'grafana', scope: 'user' },
  { name: 'linear-server', scope: 'local' },
  { name: 'deepwiki', scope: 'project' },
  { name: 'plugin:figma:figma', scope: 'plugin' },
  { name: 'claude.ai Gmail', scope: 'account' },
];
const UNBIASE: McpStdioServer = { name: 'unbiase', kind: 'app', command: '/usr/bin/nc', args: ['-U', '/run/s0.sock'] };
const ASK = { server: 'unbiase', tool: 'approval_prompt' };
const trusted = (over: Partial<AgentConnectionsForRun> = {}): AgentConnectionsForRun => ({ deniedServerNames: [], chrome: false, folderTrusted: true, ...over });
const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]) as Record<string, unknown>;

describe("Claude Code: what a run takes from the person's own Claude Code (P-UA-57)", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-conn-')));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  describe("reading Claude Code's config", () => {
    const write = (value: unknown) => {
      const file = path.join(tmp, '.claude.json');
      fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
      return file;
    };

    it('finds .claude.json in CLAUDE_CONFIG_DIR when that is absolute, else in the home folder', () => {
      expect(claudeJsonPath({ CLAUDE_CONFIG_DIR: '/Users/a/work/claude' }, '/Users/a')).toBe('/Users/a/work/claude/.claude.json');
      expect(claudeJsonPath({ CLAUDE_CONFIG_DIR: 'claude' }, '/Users/a')).toBe('/Users/a/.claude.json');
      expect(claudeJsonPath({}, '/Users/a')).toBe('/Users/a/.claude.json');
    });

    it('turns Claude in Chrome on only when the person has it on', () => {
      expect(claudeCodeConnections(tmp, [], write({ claudeInChromeDefaultEnabled: true })).chrome).toBe(true);
      expect(claudeCodeConnections(tmp, [], write({ claudeInChromeDefaultEnabled: false, cachedChromeExtensionInstalled: true })).chrome).toBe(false);
      expect(claudeCodeConnections(tmp, [], write({ claudeInChromeDefaultEnabled: 'true' })).chrome).toBe(false);
      expect(claudeCodeConnections(tmp, [], write({})).chrome).toBe(false);
    });

    it('trusts a folder only when Claude Code trusts it or a folder above it, by its path or its real path', () => {
      const repo = path.join(tmp, 'code', 'repo');
      fs.mkdirSync(repo, { recursive: true });
      const link = path.join(tmp, 'link');
      fs.symlinkSync(repo, link);
      expect(folderTrusted({ projects: { [repo]: { hasTrustDialogAccepted: true } } }, repo)).toBe(true);
      expect(folderTrusted({ projects: { [path.join(tmp, 'code')]: { hasTrustDialogAccepted: true } } }, repo)).toBe(true);
      expect(folderTrusted({ projects: { [repo]: { hasTrustDialogAccepted: true } } }, link)).toBe(true);
      expect(folderTrusted({ projects: { [repo]: { hasTrustDialogAccepted: false } } }, repo)).toBe(false);
      expect(folderTrusted({ projects: { [path.join(repo, 'sub')]: { hasTrustDialogAccepted: true } } }, repo)).toBe(false);
      expect(folderTrusted({ projects: { [`${repo}-other`]: { hasTrustDialogAccepted: true } } }, repo)).toBe(false);
      expect(folderTrusted({ projects: { [repo]: { hasTrustDialogAccepted: 'yes' } } }, repo)).toBe(false);
      expect(folderTrusted({}, repo)).toBe(false);
    });

    it('takes nothing from a config that is missing, not JSON or not an object, and keeps each turned-off name once', () => {
      for (const file of [path.join(tmp, 'missing.json'), write('{not json'), write('[1]'), tmp]) {
        expect(claudeCodeConnections(tmp, [], file)).toEqual({ deniedServerNames: [], chrome: false, folderTrusted: false });
      }
      expect(claudeCodeConnections(tmp, ['grafana', 'grafana', '', 'claude.ai Gmail'], write({})).deniedServerNames).toEqual(['grafana', 'claude.ai Gmail']);
    });
  });

  describe('the command line', () => {
    const adapter = createClaudeCodeAdapter({ isPackaged: true });

    it('on a Mac whose Claude Code has no connections, starts as before but with the isolation flags gone', () => {
      const args = adapter.args({ prompt: 'Do it.', folder: '/tmp', level: 'edit', model: 'haiku', maxTurns: 6, maxBudgetUsd: 0.5, agentConnections: trusted() });
      expect(args).toEqual(['-p', 'Do it.', '--output-format', 'stream-json', '--verbose', '--no-session-persistence',
        ...LEVEL_FLAGS.edit, '--settings', JSON.stringify({ permissions: { deny: [...guardedPathRules(os.homedir()), ...protectedFileRules('/tmp')] }, autoMemoryEnabled: false }), '--add-dir', '/tmp',
        '--append-system-prompt', LEVEL_NOTES.edit, '--model', 'haiku', '--max-turns', '6', '--max-budget-usd', '0.5']);
    });

    it("reads only the person's user settings in a folder Claude Code doesn't trust, or when nothing was worked out", () => {
      for (const agentConnections of [trusted({ folderTrusted: false }), undefined]) {
        const args = adapter.args({ prompt: 'p', folder: '/tmp', level: 'read', ...(agentConnections && { agentConnections }) });
        expect(args.slice(5, 8)).toEqual(['--setting-sources', 'user', '--no-session-persistence']);
        expect(args).not.toContain('--chrome');
      }
    });

    it('never keeps the person out of their own connections: no strict MCP list and no empty setting sources', () => {
      for (const agentConnections of [trusted(), trusted({ folderTrusted: false }), undefined]) {
        const args = adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit_and_run', mcp: { dir: '/run', servers: [UNBIASE] }, ask: ASK, ...(agentConnections && { agentConnections }) });
        expect(args).not.toContain('--strict-mcp-config');
        expect(args[args.indexOf('--setting-sources') + 1] ?? 'none').not.toBe('');
      }
    });

    it("keeps a review pass apart from the person's own Claude Code, whatever it is handed: their allow rules would widen what it may edit", () => {
      const args = adapter.args({ prompt: 'p', folder: '/tmp', level: 'read', review: true, learnedDir: '/l', agentConnections: trusted({ chrome: true, deniedServerNames: ['grafana'] }) });
      expect(args.slice(5, 9)).toEqual(['--setting-sources', '', '--strict-mcp-config', '--no-session-persistence']);
      expect(args).not.toContain('--chrome');
      expect(settingsOf(args)).not.toHaveProperty('deniedMcpServers');
    });

    it('adds Claude in Chrome when the person has it on, and only then', () => {
      expect(adapter.args({ prompt: 'p', folder: '/tmp', level: 'read', agentConnections: trusted({ chrome: true }) })).toContain('--chrome');
      expect(adapter.args({ prompt: 'p', folder: '/tmp', level: 'read', agentConnections: trusted() })).not.toContain('--chrome');
    });

    it("leaves each turned-off connection out by its exact name, one serverName key per entry, and adds nothing when none is off", () => {
      const off = adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit', agentConnections: trusted({ deniedServerNames: ['grafana', 'plugin:figma:figma', 'claude.ai Gmail'] }) });
      expect(settingsOf(off).deniedMcpServers).toEqual([{ serverName: 'grafana' }, { serverName: 'plugin:figma:figma' }, { serverName: 'claude.ai Gmail' }]);
      // The run's own deny rules, sandbox and memory setting stay beside it.
      expect(settingsOf(off)).toMatchObject({ permissions: { deny: expect.arrayContaining(protectedFileRules('/tmp')) }, autoMemoryEnabled: false });
      expect(settingsOf(adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit', agentConnections: trusted() }))).not.toHaveProperty('deniedMcpServers');
      const run = settingsOf(adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit_and_run', agentConnections: trusted({ deniedServerNames: ['grafana'] }) }));
      expect(run).toMatchObject({ sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false }, deniedMcpServers: [{ serverName: 'grafana' }] });
    });

    it("never denies a name the job's own servers use, so turning off the person's own 'unbiase' can't take our prompt tool away", () => {
      const args = adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit', mcp: { dir: '/run', servers: [UNBIASE] }, ask: ASK, agentConnections: trusted({ deniedServerNames: ['unbiase', 'grafana'] }) });
      expect(settingsOf(args).deniedMcpServers).toEqual([{ serverName: 'grafana' }]);
    });

    it("names each level's permission mode on the command line, once, so the person's defaultMode can't change whether our prompt is asked", () => {
      const cases: [PermissionLevel, Partial<StartOptions>, string][] = [
        ['read', {}, 'dontAsk'], ['read', { ask: ASK }, 'default'], ['read', { review: true, learnedDir: '/l', ask: ASK }, 'dontAsk'],
        ['edit', {}, 'acceptEdits'], ['edit', { ask: ASK }, 'acceptEdits'],
        ['edit_and_run', {}, 'acceptEdits'], ['edit_and_run', { ask: ASK }, 'acceptEdits'],
      ];
      for (const [level, extra, mode] of cases) {
        const args = adapter.args({ prompt: 'p', folder: '/tmp', level, ...extra, agentConnections: trusted({ chrome: true }) });
        expect([level, extra, args.filter((a) => a === '--permission-mode').length, args[args.indexOf('--permission-mode') + 1]]).toEqual([level, extra, 1, mode]);
        expect(args.join(' ')).not.toMatch(/bypassPermissions|dangerously-skip-permissions/);
      }
    });

    it("sends a tool of the person's own servers to our prompt tool: none of them is allowed without asking", () => {
      const args = adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit_and_run', mcp: { dir: '/run', servers: [UNBIASE] }, ask: ASK, agentConnections: trusted({ chrome: true }) });
      expect(args[args.indexOf('--permission-prompt-tool') + 1]).toBe('mcp__unbiase__approval_prompt');
      expect(args[args.indexOf('--allowedTools') + 1]).toBe('Bash,mcp__unbiase');
    });
  });

  describe('against the fake Claude Code', () => {
    const saved = { ...process.env };
    afterEach(() => {
      process.env = { ...saved };
    });

    /** The servers the init event lists for these options, as Claude Code starts with them. */
    async function initServers(start: StartOptions, env: Record<string, string> = {}): Promise<string[]> {
      Object.assign(process.env, { FAKE_CLI_AGENT_SERVERS: JSON.stringify(PERSON), FAKE_CLI_LONGEST_DELAY_MS: '1' }, env);
      if (start.mcp) fs.writeFileSync(path.join(start.mcp.dir, MCP_CONFIG_FILE), JSON.stringify(mcpConfig(start.mcp.servers)));
      const run = await runFakeCli(fixturePath('claude-code', 'happy-path'), { cwd: start.folder, args: createClaudeCodeAdapter({ isPackaged: true }).args(start) });
      const init = run.stdout.map((line) => JSON.parse(line)).find((event) => event.subtype === 'init');
      return (init.mcp_servers as { name: string }[]).map((s) => s.name);
    }
    const start = (agentConnections?: AgentConnectionsForRun): StartOptions => ({
      prompt: 'p', folder: tmp, level: 'edit', mcp: { dir: tmp, servers: [UNBIASE] }, ask: ASK, ...(agentConnections && { agentConnections }),
    });

    it("lets every kind of connection the person has load, Chrome among them, with our unbiase beside them", async () => {
      expect(await initServers(start(trusted({ chrome: true })))).toEqual(['unbiase', 'grafana', 'linear-server', 'deepwiki', 'plugin:figma:figma', 'claude.ai Gmail', 'claude-in-chrome']);
    });

    it('leaves out exactly the connection turned off, and Chrome when it is off', async () => {
      expect(await initServers(start(trusted({ deniedServerNames: ['plugin:figma:figma'] })))).toEqual(['unbiase', 'grafana', 'linear-server', 'deepwiki', 'claude.ai Gmail']);
    });

    it("leaves out the folder's own entries in a folder Claude Code doesn't trust, and keeps the person's user-level ones", async () => {
      expect(await initServers(start(trusted({ folderTrusted: false, chrome: true })))).toEqual(['unbiase', 'grafana', 'plugin:figma:figma', 'claude.ai Gmail', 'claude-in-chrome']);
    });

    async function run(agentConnections: AgentConnectionsForRun, policy: object) {
      fs.writeFileSync(path.join(tmp, 'README.md'), '# Demo\n');
      Object.assign(process.env, {
        GENFLOWLY_CLI_PATH_CLAUDE_CODE: FAKE_CLI_PATH, FAKE_CLI_FIXTURE: fixturePath('claude-code', 'happy-path'),
        FAKE_CLI_AGENT_SERVERS: JSON.stringify(PERSON), FAKE_CLI_POLICY: JSON.stringify(policy), FAKE_CLI_LONGEST_DELAY_MS: '400',
      });
      const agentRun = await createClaudeCodeAdapter({ isPackaged: false, passEnv: FAKE_CLI_ENV }).start({ ...start(agentConnections), level: 'read' });
      const events: AgentEvent[] = [];
      for await (const event of agentRun.events) events.push(event);
      return { events, result: await agentRun.result, readme: fs.readFileSync(path.join(tmp, 'README.md'), 'utf8') };
    }

    it.each([
      ['an allow list that leaves it out', { allowedMcpServers: [{ serverName: 'grafana' }] }],
      ['a deny list that names it', { deniedMcpServers: [{ serverName: 'unbiase' }] }],
    ])("stops the run with a code the apps translate when the person's settings or a policy block unbiase: %s", async (_label, policy) => {
      const { events, result, readme } = await run(trusted(), policy);
      expect(result).toMatchObject({ status: 'failed', error: { code: 'CODING_AGENT_APPROVAL_TOOL_BLOCKED', params: { agent: 'Claude Code', server: 'unbiase' } } });
      expect(events).toContainEqual({ type: 'error', code: 'CODING_AGENT_APPROVAL_TOOL_BLOCKED', text: APPROVAL_TOOL_BLOCKED });
      // Stopped at the init event, before the recorded edit.
      expect(readme).toBe('# Demo\n');
      expect(events.some((e) => e.type === 'file_read' || e.type === 'command')).toBe(false);
    }, 30_000);

    it('goes on when the policy lets unbiase load, and ignores entries Claude Code ignores', async () => {
      const { result, readme } = await run(trusted(), { allowedMcpServers: [{ serverName: 'unbiase' }, { serverName: 'grafana' }], deniedMcpServers: ['unbiase', { serverName: 'unbiase', serverUrl: 'x' }] });
      expect(result.status).toBe('finished');
      expect(readme).toMatch(/Hello from the spike\.\n$/);
    }, 30_000);
  });
});
