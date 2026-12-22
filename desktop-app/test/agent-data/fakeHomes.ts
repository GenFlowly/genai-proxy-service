import fs from 'fs';
import os from 'os';
import path from 'path';

/** A temporary home folder for an import test, with helpers to lay vendor data in it. */
export class FakeHome {
  readonly root: string;

  constructor() {
    this.root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-data-home-'));
  }

  file(relative: string, content: string | Buffer, mtimeMs?: number): string {
    const target = path.join(this.root, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
    if (mtimeMs !== undefined) fs.utimesSync(target, new Date(mtimeMs), new Date(mtimeMs));
    return target;
  }

  dir(relative: string): string {
    const target = path.join(this.root, relative);
    fs.mkdirSync(target, { recursive: true });
    return target;
  }

  /** A folder on the Mac that transcripts point at. */
  project(name: string): string {
    return this.dir(path.join('code', name));
  }

  /** Claude Code's slug for a folder: `/` and `.` become `-`. */
  static slug(folder: string): string {
    return folder.replace(/[/.]/g, '-');
  }

  remove(): void {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

const at = (hour: number, minute: number) => new Date(Date.UTC(2026, 11, 20, hour, minute)).toISOString();

/** The records of a small Claude Code transcript in a folder: a prompt, a tool, an answer. */
export function claudeTranscript(cwd: string, sessionId: string, options: { title?: string; prompt?: string; answer?: string; toolResultError?: boolean; hour?: number } = {}): string {
  const AT = (minute: number) => at(options.hour ?? 10, minute);
  const base = { sessionId, cwd, version: '2.1.309', userType: 'external', isSidechain: false, gitBranch: 'development' };
  const records: unknown[] = [
    { type: 'last-prompt', leafUuid: 'u-3', sessionId },
    { type: 'permission-mode', permissionMode: 'acceptEdits', sessionId },
    { ...base, type: 'user', uuid: 'u-1', parentUuid: null, timestamp: AT(0), message: { role: 'user', content: `${options.prompt ?? 'Fix the flaky test in retrieval'}<system-reminder>ignore this</system-reminder>` } },
    { ...base, type: 'assistant', uuid: 'a-1', parentUuid: 'u-1', timestamp: AT(1), message: { model: 'claude-fable-5-1', role: 'assistant', content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: "I'll look at the test." }, { type: 'tool_use', id: 't-1', name: 'Read', input: { file_path: `${cwd}/tests/test_x.py` } }] } },
    { ...base, type: 'user', uuid: 'u-2', parentUuid: 'a-1', timestamp: AT(2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't-1', content: 'def test_x(): ...' }] }, toolUseResult: { type: 'text', file: {} } },
    { ...base, type: 'assistant', uuid: 'a-2', parentUuid: 'u-2', timestamp: AT(3), message: { model: 'claude-fable-5-1', role: 'assistant', content: [{ type: 'tool_use', id: 't-2', name: 'Bash', input: { command: 'pytest tests/test_x.py' } }] } },
    { ...base, type: 'user', uuid: 'u-3', parentUuid: 'a-2', timestamp: AT(4), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't-2', content: options.toolResultError ? 'Exit code 1\nFAILED' : '1 passed', is_error: !!options.toolResultError }] }, toolUseResult: options.toolResultError ? {} : { stdout: '1 passed', stderr: '' } },
    { ...base, type: 'assistant', uuid: 'a-3', parentUuid: 'u-3', timestamp: AT(5), message: { model: 'claude-fable-5-1', role: 'assistant', content: [{ type: 'tool_use', id: 't-3', name: 'Edit', input: { file_path: `${cwd}/tests/test_x.py`, old_string: 'a', new_string: 'b' } }] } },
    { ...base, type: 'user', uuid: 'u-4', parentUuid: 'a-3', timestamp: AT(6), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't-3', content: 'The file has been updated.' }] } },
    { ...base, type: 'assistant', uuid: 'a-4', parentUuid: 'u-4', timestamp: AT(7), message: { model: 'claude-fable-5-1', role: 'assistant', content: [{ type: 'text', text: options.answer ?? 'Fixed: the test waited on the wrong port.' }] } },
    { type: 'api-request', requestId: 'r-1', sessionId },
    ...(options.title ? [{ type: 'ai-title', title: options.title, sessionId }] : []),
  ];
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

/** Lays a Claude Code home in the fake home: two projects, memory, a skill, the config and the things never read. */
export function layClaudeCodeHome(home: FakeHome, options: { secondProject?: boolean } = {}): { folderA: string; folderB: string } {
  const folderA = home.project('website');
  const folderB = home.project('api');
  const slugA = FakeHome.slug(folderA);
  const slugB = FakeHome.slug(folderB);
  home.file(`.claude/projects/${slugA}/11111111-1111-4111-8111-111111111111.jsonl`, claudeTranscript(folderA, '11111111-1111-4111-8111-111111111111', { title: 'Flaky retrieval test' }), 1_700_000_000_000);
  home.file(`.claude/projects/${slugA}/22222222-2222-4222-8222-222222222222.jsonl`, claudeTranscript(folderA, '22222222-2222-4222-8222-222222222222', { prompt: 'Add a README section', answer: 'Done.', hour: 12 }), 1_700_000_100_000);
  home.file(`.claude/projects/${slugA}/22222222-2222-4222-8222-222222222222/subagents/agent-1.jsonl`, '{"type":"user","message":{"role":"user","content":"sub"}}\n');
  home.file(`.claude/projects/${slugA}/memory/MEMORY.md`, '# Memory Index\n\n- [Ports](ports.md) — dev ports\n');
  home.file(`.claude/projects/${slugA}/memory/ports.md`, '---\nname: dev-ports\ndescription: Which ports the dev servers use\nmetadata:\n  type: project\n---\n\nThe web app runs on :3500 for the Mac app.\n');
  if (options.secondProject !== false) {
    home.file(`.claude/projects/${slugB}/33333333-3333-4333-8333-333333333333.jsonl`, claudeTranscript(folderB, '33333333-3333-4333-8333-333333333333', { prompt: 'Why does the build fail?', toolResultError: true, hour: 11 }));
  }
  home.file('.claude/CLAUDE.md', '# Global rules\n\nAlways run the tests.\n');
  home.file('.claude/skills/probe/SKILL.md', '---\nname: probe\ndescription: Says the token\n---\nSay PROBE-OK.\n');
  home.file('.claude/skills/probe/extra.txt', 'x');
  home.file('.claude/history.jsonl', '{"display":"Fix the flaky test","timestamp":1700000000}\n');
  home.file('.claude/settings.json', '{"model":"opus","alwaysThinkingEnabled":true}');
  home.file('.claude/.credentials.json', '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-SECRET-NEVER-READ"}}');
  home.file('.claude/paste-cache/abc.txt', 'pasted secret-looking text');
  home.file('.claude/shell-snapshots/snap.sh', 'export TOKEN=nope');
  home.file('.claude.json', JSON.stringify({
    oauthAccount: { emailAddress: 'person@example.com' },
    mcpServers: { grafana: { type: 'stdio', command: 'npx', args: ['-y', 'grafana-mcp'], env: { GRAFANA_TOKEN: 'glsa_FAKE_TOKEN' } } },
    projects: { [folderA]: { allowedTools: ['Bash'], mcpServers: { docs: { type: 'http', url: 'https://mcp.example.com/docs', headers: { Authorization: 'Bearer fake' } } } } },
  }));
  return { folderA, folderB };
}
