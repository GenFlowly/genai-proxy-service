import os from 'os';
import path from 'path';

/** Where each coding agent keeps its settings on this Mac, moved by the variables the agents themselves honour. */
export interface HarnessHomes {
  home: string;
  /** Claude Code's folder: CLAUDE_CONFIG_DIR, else ~/.claude. */
  claudeConfigDir: string;
  /** Claude Code's global config: `.claude.json` inside CLAUDE_CONFIG_DIR when that is set, else ~/.claude.json. */
  claudeJson: string;
  /** Codex's folder: CODEX_HOME, else ~/.codex. */
  codexHome: string;
  /** OpenCode's config folder: $XDG_CONFIG_HOME/opencode, else ~/.config/opencode. */
  opencodeConfigDir: string;
  /** OpenCode's data folder: $XDG_DATA_HOME/opencode, else ~/.local/share/opencode. */
  opencodeDataDir: string;
  /** OPENCODE_CONFIG: one more config file OpenCode merges in, when set. */
  opencodeConfigFile: string | null;
}

const absolute = (value: string | undefined): string | undefined => (value && path.isAbsolute(value) ? value : undefined);

/**
 * The agents' folders. Only absolute values of the variables count, as the agents read them; with
 * `ignoreEnv` (an unpackaged app under test pointed at a fake home) every folder is the default
 * one under `home`.
 */
export function harnessHomes(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), ignoreEnv = false): HarnessHomes {
  const moved = (name: string) => (ignoreEnv ? undefined : absolute(env[name]));
  const claudeDir = moved('CLAUDE_CONFIG_DIR');
  return {
    home,
    claudeConfigDir: claudeDir ?? path.join(home, '.claude'),
    claudeJson: path.join(claudeDir ?? home, '.claude.json'),
    codexHome: moved('CODEX_HOME') ?? path.join(home, '.codex'),
    opencodeConfigDir: path.join(moved('XDG_CONFIG_HOME') ?? path.join(home, '.config'), 'opencode'),
    opencodeDataDir: path.join(moved('XDG_DATA_HOME') ?? path.join(home, '.local', 'share'), 'opencode'),
    opencodeConfigFile: moved('OPENCODE_CONFIG') ?? null,
  };
}
