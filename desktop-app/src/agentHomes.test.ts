import fs from 'fs';
import path from 'path';
import { agentHomes } from './agentHomes';

describe("the coding agents' folders", () => {
  it('are the defaults under the home folder, moved only by absolute values of the variables the agents honour', () => {
    expect(agentHomes({}, '/h')).toEqual({
      home: '/h', claudeCode: '/h/.claude', claudeJson: '/h/.claude.json', codex: '/h/.codex',
      opencodeData: '/h/.local/share/opencode', opencodeConfig: '/h/.config/opencode', opencodeConfigFile: null,
      cursor: '/h/.cursor', cursorSupport: '/h/Library/Application Support/Cursor/User',
    });
    expect(agentHomes({ CLAUDE_CONFIG_DIR: '/c', CODEX_HOME: '/x', XDG_CONFIG_HOME: '/cfg', XDG_DATA_HOME: '/data', OPENCODE_CONFIG: '/o.json' }, '/h')).toMatchObject({
      claudeCode: '/c', claudeJson: '/c/.claude.json', codex: '/x', opencodeConfig: '/cfg/opencode', opencodeData: '/data/opencode', opencodeConfigFile: '/o.json',
    });
    expect(agentHomes({ CLAUDE_CONFIG_DIR: 'relative', CODEX_HOME: 'rel' }, '/h')).toMatchObject({ claudeJson: '/h/.claude.json', codex: '/h/.codex' });
  });

  it("put Claude Code's .claude.json inside CLAUDE_CONFIG_DIR when that is set, as Claude Code reads it (UA-991, UA-993)", () => {
    expect(agentHomes({ CLAUDE_CONFIG_DIR: '/moved' }, '/h')).toMatchObject({ claudeCode: '/moved', claudeJson: '/moved/.claude.json' });
  });

  it('ignore the variables for a fake home under test', () => {
    expect(agentHomes({ CLAUDE_CONFIG_DIR: '/moved', CODEX_HOME: '/x' }, '/fake', true)).toMatchObject({ claudeCode: '/fake/.claude', claudeJson: '/fake/.claude.json', codex: '/fake/.codex' });
  });
});

/**
 * UA-991 and UA-993 were one bug fixed twice: Claude Code's config path was worked out in several
 * modules and each missed CLAUDE_CONFIG_DIR in its own way. Only agentHomes.ts may know where an
 * agent keeps its files or read the variables that move them.
 */
describe("one definition of the agents' folders", () => {
  const SRC = __dirname;
  const OWNER = path.join(SRC, 'agentHomes.ts');
  const PATTERNS: [string, RegExp][] = [
    ['reads a variable that moves an agent\'s folder', /\benv(?:\.|\[\s*['"`])(?:CLAUDE_CONFIG_DIR|CODEX_HOME|XDG_CONFIG_HOME|XDG_DATA_HOME|OPENCODE_CONFIG)\b/],
    ['names Claude Code\'s global config', /['"`][^'"`\n]*\.claude\.json['"`]/],
    ['joins a path to an agent\'s folder', /path\.(?:join|resolve)\([^)\n]*['"`]\.(?:claude|codex|cursor)['"`]/],
    ['joins a path to OpenCode\'s folders', /path\.(?:join|resolve)\([^)\n]*['"`](?:\.config|\.local)['"`][^)\n]*['"`](?:share|opencode)['"`]/],
  ];

  function sources(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) return sources(file);
      return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [file] : [];
    });
  }

  it('is agentHomes.ts: no other source file works out where Claude Code, Codex or OpenCode keep their files', () => {
    const found = sources(SRC).filter((file) => file !== OWNER).flatMap((file) => {
      const lines = fs.readFileSync(file, 'utf8').split('\n');
      return lines.flatMap((line, i) => (line.trim().startsWith('*') || line.trim().startsWith('//') ? [] : PATTERNS
        .filter(([, pattern]) => pattern.test(line))
        .map(([what]) => `${path.relative(SRC, file)}:${i + 1} ${what}`)));
    });
    expect(found).toEqual([]);
  });

  it('catches a second copy', () => {
    const copy = "const dir = env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude'); const f = path.join(dir, '.claude.json');";
    expect(PATTERNS.filter(([, pattern]) => pattern.test(copy)).map(([what]) => what)).toHaveLength(3);
    expect(PATTERNS.some(([, pattern]) => pattern.test("path.join(home, '.local', 'share', 'opencode')"))).toBe(true);
  });
});
