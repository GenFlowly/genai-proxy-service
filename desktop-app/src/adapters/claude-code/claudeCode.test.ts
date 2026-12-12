import fs from 'fs';
import { fixturePath } from '../../../test/fake-cli/fakeCli';
import { describeConformance } from '../../../test/adapters/conformance';
import { FAKE_CLI_ENV } from '../../../test/fake-cli/fakeCli';
import { createClaudeCodeAdapter, LEVEL_FLAGS, LEVEL_NOTES } from './index';
import { ClaudeCodeParser, UnsupportedOutput } from './parser';

describeConformance({
  make: () => createClaudeCodeAdapter({ isPackaged: false, passEnv: FAKE_CLI_ENV }),
  agent: 'claude-code',
  cliPathEnv: 'GENFLOWLY_CLI_PATH_CLAUDE_CODE',
  levelFlags: {
    read: ['--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk'],
    edit: ['--tools', 'Read,Edit,Write,Glob,Grep', '--permission-mode', 'acceptEdits'],
    edit_and_run: ['--tools', 'Read,Edit,Write,Glob,Grep,Bash', '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash'],
  },
  forbiddenFlags: ['--dangerously-skip-permissions', 'bypassPermissions'],
  version: '2.1.309',
});

/** The recorded stdout lines of a fixture. */
const lines = (scenario: string): string[] =>
  fs.readFileSync(fixturePath('claude-code', scenario), 'utf8').split('\n')
    .filter((l) => l.trim() && !l.startsWith('//')).map((l) => JSON.parse(l))
    .flatMap((step: { stdout?: string; onStop?: { stdout: string[] } }) => [...(step.stdout !== undefined ? [step.stdout] : []), ...(step.onStop?.stdout ?? [])]);

const parse = (scenario: string) => {
  const parser = new ClaudeCodeParser();
  return { parser, events: lines(scenario).flatMap((line) => parser.line(line)) };
};

describe('Claude Code: the command line', () => {
  const adapter = createClaudeCodeAdapter({ isPackaged: true });

  it("leaves out the person's own settings and MCP servers, and keeps no session", () => {
    const args = adapter.args({ prompt: 'Do it.', folder: '/tmp', level: 'edit', model: 'haiku', maxTurns: 6, maxBudgetUsd: 0.5 });
    expect(args).toEqual(['-p', 'Do it.', '--output-format', 'stream-json', '--verbose',
      '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence',
      ...LEVEL_FLAGS.edit, '--append-system-prompt', LEVEL_NOTES.edit, '--model', 'haiku', '--max-turns', '6', '--max-budget-usd', '0.5']);
  });

  it('tells the agent its level in words, so it answers within it', () => {
    expect(LEVEL_NOTES.read).toMatch(/can only read.*can't edit files or run commands/);
    expect(LEVEL_NOTES.edit).toMatch(/can't run commands/);
    for (const level of ['read', 'edit', 'edit_and_run'] as const) {
      const args = adapter.args({ prompt: 'p', folder: '/tmp', level });
      expect(args[args.indexOf('--append-system-prompt') + 1]).toBe(LEVEL_NOTES[level]);
    }
  });

  it('passes no model when the step names none', () => {
    expect(adapter.args({ prompt: 'p', folder: '/tmp', level: 'read' })).not.toContain('--model');
  });
});

describe('Claude Code: every recorded line', () => {
  it.each(['happy-path', 'edit-files', 'exit-nonzero', 'long-run', 'stopped', 'not-signed-in', 'unknown-model'])('%s parses', (scenario) => {
    expect(() => parse(scenario)).not.toThrow();
  });

  it('happy path: the read, the command with its output, the answer and usage', () => {
    const { events, parser } = parse('happy-path');
    expect(events.find((e) => e.type === 'file_read')).toEqual({ type: 'file_read', path: '/Users/dev/demo/README.md' });
    const finished = events.find((e) => e.type === 'command' && e.status === 'finished');
    expect(finished).toMatchObject({ exitCode: 0, command: expect.stringContaining('git status'), output: expect.stringContaining('Hello from the spike.') });
    expect(events.at(-1)).toMatchObject({ type: 'final', isError: false, text: expect.stringContaining('README.md') });
    expect(parser.usage).toMatchObject({ outputTokens: 630, cacheReadTokens: 17297, cacheWriteTokens: 9395 });
    expect(parser.usage!.costUsd).toBeCloseTo(0.0024, 4);
    expect(parser.model).toBe('claude-haiku-5-5');
    expect(parser.version).toBe('2.1.309');
  });

  it('edit files: the edit, and the command the level refused', () => {
    const { events } = parse('edit-files');
    expect(events.find((e) => e.type === 'file_edit')).toEqual({ type: 'file_edit', path: '/Users/dev/demo/README.md' });
    expect(events.find((e) => e.type === 'command' && e.status === 'refused')).toMatchObject({ text: expect.stringContaining('No such tool available: Bash') });
  });

  it('a failing command: its exit code from the "Exit code" line, and the rest as its output', () => {
    const finished = parse('exit-nonzero').events.find((e) => e.type === 'command' && e.status === 'finished');
    expect(finished).toMatchObject({ exitCode: 128, output: expect.stringMatching(/^fatal: ambiguous argument/) });
  });

  it('signed out and an unknown model: errors with their codes', () => {
    expect(parse('not-signed-in').parser.error?.code).toBe('CODING_AGENT_CLI_SIGNED_OUT');
    expect(parse('unknown-model').parser.error?.code).toBe('CODING_AGENT_MODEL_UNKNOWN');
  });

  it('a stopped command: exit 137 from what Claude Code prints on the way out', () => {
    expect(parse('stopped').events.find((e) => e.type === 'command' && e.status === 'finished')).toMatchObject({ exitCode: 137 });
  });

  it('a long run: progress ticks and system notices carry nothing', () => {
    const { events } = parse('long-run');
    expect(events.filter((e) => e.type === 'command' && e.status === 'finished')).toHaveLength(2);
  });

  it.each([
    ['an unknown event type', '{"type":"workspace_snapshot"}'],
    ['a line that is not JSON', 'Note: this line is not JSON'],
    ['an unknown message part', '{"type":"assistant","message":{"content":[{"type":"hologram"}]}}'],
    ['an unknown result part', '{"type":"user","message":{"content":[{"type":"video"}]}}'],
  ])('rejects %s', (_label, line) => {
    expect(() => new ClaudeCodeParser().line(line)).toThrow(UnsupportedOutput);
  });

  it('allows any system notice, since they carry no work', () => {
    expect(new ClaudeCodeParser().line('{"type":"system","subtype":"something_new"}')).toEqual([]);
  });
});
