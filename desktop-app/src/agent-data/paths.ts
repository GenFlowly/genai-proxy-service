import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { Vendor } from './model';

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
