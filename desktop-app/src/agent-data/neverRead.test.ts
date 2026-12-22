import fs from 'fs';
import os from 'os';
import path from 'path';
import { guardedFs, mayQuery, mayRead, NeverReadError } from './neverRead';

describe('what is never read', () => {
  const home = '/Users/p/.claude';

  it('refuses sign-ins, caches and settings for Claude Code, at any depth', () => {
    expect(mayRead('claude-code', home, `${home}/.credentials.json`)).toBe(false);
    expect(mayRead('claude-code', home, `${home}/paste-cache/x.txt`)).toBe(false);
    expect(mayRead('claude-code', home, `${home}/shell-snapshots/snap.sh`)).toBe(false);
    expect(mayRead('claude-code', home, `${home}/settings.json`)).toBe(false);
    expect(mayRead('claude-code', home, `${home}/projects/x/deep/id_rsa`)).toBe(false);
    expect(mayRead('claude-code', home, `${home}/projects/x/server.pem`)).toBe(false);
    expect(mayRead('claude-code', home, `${home}/projects/x/a.jsonl`)).toBe(true);
    expect(mayRead('claude-code', home, `${home}/projects/x/memory/MEMORY.md`)).toBe(true);
    expect(mayRead('claude-code', home, `${home}/CLAUDE.md`)).toBe(true);
  });

  it("refuses Codex's sign-in, logs and caches, and OpenCode's credential tables", () => {
    expect(mayRead('codex', '/Users/p/.codex', '/Users/p/.codex/auth.json')).toBe(false);
    expect(mayRead('codex', '/Users/p/.codex', '/Users/p/.codex/logs_2.sqlite')).toBe(false);
    expect(mayRead('codex', '/Users/p/.codex', '/Users/p/.codex/.tmp/x')).toBe(false);
    expect(mayRead('codex', '/Users/p/.codex', '/Users/p/.codex/config.toml')).toBe(true);
    expect(mayRead('codex', '/Users/p/.codex', '/Users/p/.codex/state_5.sqlite')).toBe(true);
    for (const table of ['credential', 'env_secret', 'account', 'account_state', 'control_account', 'blob']) expect(mayQuery('opencode', table)).toBe(false);
    expect(mayQuery('opencode', 'session_v2')).toBe(true);
  });

  it('the guarded file system throws before opening, and lists only what may be read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'never-read-'));
    try {
      fs.writeFileSync(path.join(dir, '.credentials.json'), 'secret');
      fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'rules');
      fs.mkdirSync(path.join(dir, 'paste-cache'));
      const g = guardedFs('claude-code', dir);
      expect(() => g.readFile(path.join(dir, '.credentials.json'))).toThrow(NeverReadError);
      expect(() => g.createReadStream(path.join(dir, '.credentials.json'))).toThrow(NeverReadError);
      expect(g.exists(path.join(dir, '.credentials.json'))).toBe(false);
      expect(g.readdir(dir)).toEqual(['CLAUDE.md']);
      expect(g.readFile(path.join(dir, 'CLAUDE.md'))).toBe('rules');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
