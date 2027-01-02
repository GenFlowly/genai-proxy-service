import fs from 'fs';
import os from 'os';
import path from 'path';
import { FAKE_CLI_ENV, FAKE_CLI_PATH, fixturePath, runFakeCli } from '../../../test/fake-cli/fakeCli';
import type { AgentConnectionsForRun, AgentEvent, McpStdioServer, PermissionLevel, StartOptions } from '../types';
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
const trusted = (over: Partial<AgentConnectionsForRun> = {}): AgentConnectionsForRun => ({ deniedServerNames: [], chrome: false, folderTrusted: true, allowedTools: [], disallowedTools: [], ...over });
const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]) as Record<string, unknown>;

describe("Claude Code: what a run takes from the person's own Claude Code (P-UA-57)", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-conn-')));
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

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

    it("lets a tool the person set to Allow run without asking, and leaves one set to Off out of the run (UA-957)", () => {
      const args = adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit', mcp: { dir: '/run', servers: [UNBIASE] }, ask: ASK, agentConnections: trusted({
        allowedTools: ['mcp__linear-server__list_issues'], disallowedTools: ['mcp__claude_ai_Gmail__send_email'],
      }) });
      expect(args[args.indexOf('--allowedTools') + 1].split(',')).toEqual(expect.arrayContaining(['mcp__unbiase', 'mcp__linear-server__list_issues']));
      expect(args[args.indexOf('--disallowedTools') + 1]).toBe('mcp__claude_ai_Gmail__send_email');
    });

    it("adds no tool rule without a choice, in a review pass, or for a server named like the job's own", () => {
      expect(adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit', agentConnections: trusted() })).not.toContain('--disallowedTools');
      const review = adapter.args({ prompt: 'p', folder: '/tmp', level: 'read', review: true, learnedDir: '/l', agentConnections: trusted({ allowedTools: ['mcp__linear-server__x'], disallowedTools: ['mcp__linear-server__y'] }) });
      expect(review.join(' ')).not.toMatch(/linear-server/);
      const clash = adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit', mcp: { dir: '/run', servers: [UNBIASE] }, ask: ASK, agentConnections: trusted({ disallowedTools: ['mcp__unbiase__approval_prompt'] }) });
      expect(clash).not.toContain('--disallowedTools');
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
