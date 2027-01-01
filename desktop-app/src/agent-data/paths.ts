import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { claudeJsonPath } from '../adapters/claude-code/connections';
import type { Vendor } from './model';

/** Where each vendor keeps its data on this Mac. */
export interface VendorHomes {
  home: string;
  claudeCode: string;
  claudeJson: string;
  codex: string;
  opencodeData: string;
  opencodeConfig: string;
  cursor: string;
  cursorSupport: string;
}

/**
 * The vendors' folders: their defaults under the home folder, moved by the variables the CLIs
 * themselves honour. With a sources home (an unpackaged app under test), every folder is the
 * default one under it, and the variables are ignored.
 */
export function vendorHomes(env: NodeJS.ProcessEnv = process.env, home = os.homedir(), sourcesHome?: string): VendorHomes {
  const base = sourcesHome ?? home;
  const moved = (name: string) => (sourcesHome ? undefined : env[name]);
  const abs = (value: string | undefined) => (value && path.isAbsolute(value) ? value : undefined);
  return {
    home: base,
    claudeCode: abs(moved('CLAUDE_CONFIG_DIR')) ?? path.join(base, '.claude'),
    claudeJson: claudeJsonPath(sourcesHome ? {} : env, base),
    codex: abs(moved('CODEX_HOME')) ?? path.join(base, '.codex'),
    opencodeData: path.join(abs(moved('XDG_DATA_HOME')) ?? path.join(base, '.local', 'share'), 'opencode'),
    opencodeConfig: path.join(abs(moved('XDG_CONFIG_HOME')) ?? path.join(base, '.config'), 'opencode'),
    cursor: path.join(base, '.cursor'),
    cursorSupport: path.join(base, 'Library', 'Application Support', 'Cursor', 'User'),
  };
}

/** The workspace record for conversations whose folder is unknown or gone. */
export const OTHER_FOLDER_ID = 'other';

/** A folder's id in the agent data folder: a hash of its real path, so a link and its target share one record. */
export function folderId(folder: string): string {
  let real = folder;
  try {
    real = fs.realpathSync(folder);
  } catch {
    // A folder that is gone keeps its id from the path it had.
  }
  return crypto.createHash('sha256').update(real).digest('hex').slice(0, 16);
}

/** The agent data folder's layout. */
export class AgentDataPaths {
  constructor(readonly root: string) {}

  get storeFile(): string {
    return path.join(this.root, 'store.json');
  }

  get indexFile(): string {
    return path.join(this.root, 'index.sqlite');
  }

  get global(): string {
    return path.join(this.root, 'global');
  }

  get workspaces(): string {
    return path.join(this.root, 'workspaces');
  }

  workspace(id: string): string {
    return path.join(this.workspaces, id);
  }

  /** A vendor's whole folder, copied for the Terminal switch. */
  vendorCopy(vendor: Vendor): string {
    return path.join(this.root, 'vendors', vendor);
  }

  static under(userData: string): AgentDataPaths {
    return new AgentDataPaths(path.join(userData, 'agent-data'));
  }
}
