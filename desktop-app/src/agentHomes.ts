import os from 'os';
import path from 'path';

/**
 * Where each coding agent keeps its files on this Mac. The only place that knows these paths and
 * the variables that move them (test/agentHomes.test.ts fails on a second copy): the agent data
 * import, the Terminal switch, the connection readers, the model lists and the run start all read
 * them from here.
 */
export interface AgentHomes {
  home: string;
  /** Claude Code's folder: CLAUDE_CONFIG_DIR, else ~/.claude. */
  claudeCode: string;
  /** Claude Code's global config: `.claude.json` inside CLAUDE_CONFIG_DIR when that is set, else ~/.claude.json. */
  claudeJson: string;
  /** Codex's folder: CODEX_HOME, else ~/.codex. */
  codex: string;
  /** OpenCode's data folder: $XDG_DATA_HOME/opencode, else ~/.local/share/opencode. */
  opencodeData: string;
  /** OpenCode's config folder: $XDG_CONFIG_HOME/opencode, else ~/.config/opencode. */
  opencodeConfig: string;
  /** OPENCODE_CONFIG: one more config file OpenCode merges in, when set. */
  opencodeConfigFile: string | null;
  cursor: string;
  cursorSupport: string;
}

/** The variables the agents themselves honour to move their files, which their status commands and runs are given. */
export const AGENT_HOME_ENV = {
  'claude-code': ['CLAUDE_CONFIG_DIR'],
  codex: ['CODEX_HOME'],
  opencode: ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'OPENCODE_CONFIG'],
} as const;

/** Claude Code's global config file's name, inside the folder agentHomes picks for it. */
export const CLAUDE_JSON = '.claude.json';

const absolute = (value: string | undefined): string | undefined => (value && path.isAbsolute(value) ? value : undefined);

/**
 * The agents' folders. Only absolute values of the variables count, as the agents read them. With
 * `ignoreEnv` (an unpackaged app under test pointed at a fake home) every folder is the default one
 * under `home`.
 */
export function agentHomes(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), ignoreEnv = false): AgentHomes {
  const moved = (name: string) => (ignoreEnv ? undefined : absolute(env[name]));
  const claudeDir = moved('CLAUDE_CONFIG_DIR');
  return {
    home,
    claudeCode: claudeDir ?? path.join(home, '.claude'),
    claudeJson: path.join(claudeDir ?? home, CLAUDE_JSON),
    codex: moved('CODEX_HOME') ?? path.join(home, '.codex'),
    opencodeData: path.join(moved('XDG_DATA_HOME') ?? path.join(home, '.local', 'share'), 'opencode'),
    opencodeConfig: path.join(moved('XDG_CONFIG_HOME') ?? path.join(home, '.config'), 'opencode'),
    opencodeConfigFile: moved('OPENCODE_CONFIG') ?? null,
    cursor: path.join(home, '.cursor'),
    cursorSupport: path.join(home, 'Library', 'Application Support', 'Cursor', 'User'),
  };
}
