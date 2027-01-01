import fs from 'fs';
import os from 'os';
import path from 'path';
import type { LogFields } from '../runner/log';
import type { Vendor } from './model';
import { agentHomes, type AgentHomes } from '../agentHomes';
import type { AgentDataStore } from './store';

export const SHELL_BLOCK_START = '# >>> Unbiase Code agent data >>>';
export const SHELL_BLOCK_END = '# <<< Unbiase Code agent data <<<';

export interface TerminalSwitchState {
  on: boolean;
  copiedAt: string | null;
  claudeCopy: string;
  codexCopy: string;
  /** The two `export` lines, with absolute paths, as they go into the shell file. */
  lines: string[];
  shellFile: string;
  /** Whether the marked block is in the shell file. */
  inShell: boolean;
}

export interface TerminalSwitchDeps {
  store: AgentDataStore;
  homes: () => AgentHomes;
  /** The shell file the block goes into; ~/.zshrc unless told otherwise. */
  shellFile?: string;
  /** Whether an import runs right now; the switch refuses to turn on during one. */
  importRunning?: () => boolean;
  log: (event: string, fields?: LogFields) => void;
  now?: () => Date;
}

export class SwitchBusy extends Error {
  constructor() {
    super('An import is running. Turn the Terminal switch on once it has ended.');
  }
}

const COPIED: { vendor: Vendor; home: keyof Pick<AgentHomes, 'claudeCode' | 'codex'> }[] = [
  { vendor: 'claude-code', home: 'claudeCode' },
  { vendor: 'codex', home: 'codex' },
];

/**
 * Copies a vendor's whole folder: files and folders only, links skipped, everything private to
 * the person. Nothing is filtered: the CLI needs its full state, sign-in included, which is why
 * the never-read list does not apply here.
 */
async function copyFolder(source: string, destination: string): Promise<number> {
  let files = 0;
  const walk = async (from: string, to: string) => {
    await fs.promises.mkdir(to, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(to, 0o700);
    for (const entry of await fs.promises.readdir(from, { withFileTypes: true })) {
      const item = path.join(from, entry.name);
      const target = path.join(to, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(item, target);
      else if (entry.isFile()) {
        await fs.promises.copyFile(item, target);
        await fs.promises.chmod(target, 0o600);
        files++;
      }
    }
  };
  await walk(await fs.promises.realpath(source), destination);
  return files;
}

/**
 * Claude Code reads `.claude.json` (its servers, projects and trust) inside CLAUDE_CONFIG_DIR once
 * that is set, so the copy gets one; one already there is the copy's own and stays. Whether it was copied.
 */
async function copyClaudeJson(source: string, copyDir: string): Promise<boolean> {
  const target = agentHomes({ CLAUDE_CONFIG_DIR: copyDir }).claudeJson;
  if (fs.existsSync(target) || !fs.existsSync(source)) return false;
  await fs.promises.copyFile(source, target);
  await fs.promises.chmod(target, 0o600);
  return true;
}

/**
 * The Terminal switch (UA-397): Claude Code and Codex run in Terminal use copies of their folders
 * inside the agent data folder, pointed at by two variables in the shell file. The copies are
 * made once, when the switch first goes on, and stay when it goes off.
 */
export class TerminalSwitch {
  private readonly shellFile: string;
  private readonly now: () => Date;
  private copying = false;

  constructor(private readonly deps: TerminalSwitchDeps) {
    this.shellFile = deps.shellFile ?? path.join(os.homedir(), '.zshrc');
    this.now = deps.now ?? (() => new Date());
  }

  private copy(vendor: Vendor): string {
    return this.deps.store.paths.vendorCopy(vendor);
  }

  private block(): string {
    return [SHELL_BLOCK_START, ...this.state().lines, SHELL_BLOCK_END].join('\n');
  }

  private readShell(): string {
    try {
      return fs.readFileSync(this.shellFile, 'utf8');
    } catch {
      return '';
    }
  }

  private writeShell(text: string): void {
    fs.mkdirSync(path.dirname(this.shellFile), { recursive: true });
    fs.writeFileSync(this.shellFile, text, 'utf8');
  }

  /** The marked block as it stands in the file: where it starts, and where the text after it begins. */
  private findBlock(text: string): { start: number; end: number } | null {
    const start = text.indexOf(SHELL_BLOCK_START);
    if (start < 0 || (start > 0 && text[start - 1] !== '\n')) return null;
    const endMarker = text.indexOf(SHELL_BLOCK_END, start);
    if (endMarker < 0) return null;
    let end = endMarker + SHELL_BLOCK_END.length;
    if (text[end] === '\n') end++;
    return { start, end };
  }

  state(): TerminalSwitchState {
    const saved = this.deps.store.read().terminalSwitch;
    const claudeCopy = this.copy('claude-code');
    const codexCopy = this.copy('codex');
    return {
      on: saved?.on ?? false,
      copiedAt: saved?.copiedAt ?? null,
      claudeCopy,
      codexCopy,
      lines: [`export CLAUDE_CONFIG_DIR="${claudeCopy}"`, `export CODEX_HOME="${codexCopy}"`],
      shellFile: this.shellFile,
      inShell: this.findBlock(this.readShell()) !== null,
    };
  }

  async turnOn(): Promise<TerminalSwitchState> {
    if (this.copying || this.deps.importRunning?.()) throw new SwitchBusy();
    this.copying = true;
    try {
      const homes = this.deps.homes();
      let copied = false;
      for (const { vendor, home } of COPIED) {
        const source = homes[home];
        const destination = this.copy(vendor);
        if (fs.existsSync(destination)) {
          this.deps.log('vendor copy kept', { vendor, path: destination });
        } else if (!fs.existsSync(source)) {
          this.deps.log('vendor folder missing, not copied', { vendor, path: source });
          continue;
        } else {
          const files = await copyFolder(source, destination);
          copied = true;
          this.deps.log('vendor folder copied', { vendor, from: source, to: destination, files });
        }
        if (vendor === 'claude-code' && await copyClaudeJson(homes.claudeJson, destination)) {
          copied = true;
          this.deps.log('vendor config copied', { vendor, from: homes.claudeJson, to: destination });
        }
      }
      const at = this.now().toISOString();
      this.deps.store.update((store) => ({ ...store, terminalSwitch: { on: true, copiedAt: copied ? at : (store.terminalSwitch?.copiedAt ?? at) } }));
      this.deps.log('terminal switch on');
    } finally {
      this.copying = false;
    }
    return this.state();
  }

  async turnOff(): Promise<TerminalSwitchState> {
    this.deps.store.update((store) => ({ ...store, terminalSwitch: { ...store.terminalSwitch, on: false } }));
    this.deps.log('terminal switch off');
    return this.state();
  }

  /** Puts the marked block into the shell file once; a block with older paths is replaced in place. */
  addToShell(): TerminalSwitchState {
    const text = this.readShell();
    const block = this.block();
    const found = this.findBlock(text);
    if (found) {
      const current = text.slice(found.start, found.end).replace(/\n$/, '');
      if (current !== block) this.writeShell(`${text.slice(0, found.start)}${block}\n${text.slice(found.end)}`);
    } else {
      const separator = text === '' || text.endsWith('\n') ? '' : '\n';
      this.writeShell(`${text}${separator}${block}\n`);
    }
    this.deps.log('shell block added', { file: this.shellFile });
    return this.state();
  }

  /** Takes exactly the marked block out of the shell file; everything else stays byte for byte. */
  removeFromShell(): TerminalSwitchState {
    const text = this.readShell();
    const found = this.findBlock(text);
    if (found) {
      this.writeShell(`${text.slice(0, found.start)}${text.slice(found.end)}`);
      this.deps.log('shell block removed', { file: this.shellFile });
    }
    return this.state();
  }

  /** The sources the importers read: the copies while the switch is on, the vendor folders otherwise. */
  homes(): AgentHomes {
    const homes = this.deps.homes();
    if (!this.state().on) return homes;
    const copies = agentHomes({ CLAUDE_CONFIG_DIR: this.copy('claude-code'), CODEX_HOME: this.copy('codex') }, homes.home);
    return { ...homes, claudeCode: copies.claudeCode, claudeJson: copies.claudeJson, codex: copies.codex };
  }
}
