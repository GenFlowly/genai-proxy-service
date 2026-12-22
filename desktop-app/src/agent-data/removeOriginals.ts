import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { FileState } from './historyIndex';
import { Vendor, VENDOR_NAMES } from './model';
import type { AgentDataStore } from './store';

/** What Remove the originals would do for a vendor, checked right before it is done. */
export interface RemovalPlan {
  id: string;
  vendor: Vendor;
  madeAt: string;
  /** Whether this vendor's originals can be removed at all. */
  offered: boolean;
  reason?: string;
  goes: { path: string; bytes: number; kind: FileState['kind'] }[];
  stays: { path: string; reason: string }[];
  bytes: number;
}

export interface RemovalResult {
  trashed: number;
  bytes: number;
  failed: { path: string; reason: string }[];
}

export class StalePlan extends Error {
  constructor() {
    super('The plan is out of date. Look at what would go again.');
  }
}

/** How long a plan stays good for. */
export const PLAN_TTL_MS = 10 * 60 * 1000;

const NOT_OFFERED: Partial<Record<Vendor, string>> = {
  opencode: "OpenCode keeps its sessions inside its database, next to its sign-ins, and Unbiase Code never edits a vendor's database.",
  cursor: 'Importing from Cursor is coming soon.',
};

function sha256(file: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buffer = Buffer.alloc(1 << 20);
    let read: number;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** The vendor's files that were imported and are still exactly what was imported. */
export function planRemoveOriginals(store: AgentDataStore, vendor: Vendor, now = new Date()): RemovalPlan {
  const plan: RemovalPlan = { id: crypto.randomUUID(), vendor, madeAt: now.toISOString(), offered: !NOT_OFFERED[vendor], goes: [], stays: [], bytes: 0 };
  if (!plan.offered) {
    plan.reason = NOT_OFFERED[vendor];
    return plan;
  }
  for (const file of store.index.filesOf(vendor)) {
    if (file.kind === 'mcpServers') continue;
    const source = file.sourcePath.includes('#') ? null : file.sourcePath;
    if (!source) continue;
    let stat: fs.Stats;
    try {
      stat = fs.statSync(source);
    } catch {
      continue;
    }
    if (stat.size !== file.size || Math.floor(stat.mtimeMs) !== Math.floor(file.mtimeMs)) {
      plan.stays.push({ path: source, reason: 'changed since the import' });
      continue;
    }
    if (file.sha256 && sha256(source) !== file.sha256) {
      plan.stays.push({ path: source, reason: 'changed since the import' });
      continue;
    }
    if (!file.copiedTo || !fs.existsSync(file.copiedTo)) {
      plan.stays.push({ path: source, reason: 'no copy in the agent data folder' });
      continue;
    }
    plan.goes.push({ path: source, bytes: stat.size, kind: file.kind });
    plan.bytes += stat.size;
    if (file.kind === 'conversations' && vendor === 'claude-code') {
      const attachments = source.replace(/\.jsonl$/, '');
      if (fs.existsSync(attachments) && fs.statSync(attachments).isDirectory()) {
        const bytes = folderBytes(attachments);
        plan.goes.push({ path: attachments, bytes, kind: 'raw' });
        plan.bytes += bytes;
      }
    }
    if (file.kind === 'skills') {
      const folder = path.dirname(source);
      plan.goes[plan.goes.length - 1] = { path: folder, bytes: folderBytes(folder), kind: 'skills' };
    }
  }
  return plan;
}

function folderBytes(folder: string): number {
  let total = 0;
  for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
    const item = path.join(folder, entry.name);
    if (entry.isDirectory()) total += folderBytes(item);
    else if (entry.isFile()) total += fs.statSync(item).size;
  }
  return total;
}

/**
 * Moves the plan's files to the Trash, checking each again first, then the folders this emptied.
 * Sign-ins, settings, config files and the vendors' databases are never in a plan.
 */
export async function removeOriginals(store: AgentDataStore, plan: RemovalPlan, trash: (target: string) => Promise<void>, now = new Date()): Promise<RemovalResult> {
  if (now.getTime() - new Date(plan.madeAt).getTime() > PLAN_TTL_MS) throw new StalePlan();
  const fresh = planRemoveOriginals(store, plan.vendor, now);
  const still = new Set(fresh.goes.map((g) => g.path));
  const result: RemovalResult = { trashed: 0, bytes: 0, failed: [] };
  const parents = new Set<string>();
  for (const item of plan.goes) {
    if (!still.has(item.path)) {
      result.failed.push({ path: item.path, reason: 'changed since the plan' });
      continue;
    }
    try {
      await trash(item.path);
      result.trashed++;
      result.bytes += item.bytes;
      parents.add(path.dirname(item.path));
    } catch (error) {
      result.failed.push({ path: item.path, reason: (error as Error).message });
    }
  }
  for (const parent of [...parents].sort((a, b) => b.length - a.length)) {
    try {
      if (fs.existsSync(parent) && fs.readdirSync(parent).length === 0 && !isVendorRoot(store, plan.vendor, parent)) await trash(parent);
    } catch {
      // A folder that can't go stays; the files are gone.
    }
  }
  return result;
}

/** The vendor's own top folders are never trashed, however empty. */
function isVendorRoot(_store: AgentDataStore, vendor: Vendor, folder: string): boolean {
  const base = path.basename(folder);
  return (vendor === 'claude-code' && ['.claude', 'projects', 'memory', 'skills'].includes(base))
    || (vendor === 'codex' && ['.codex', 'sessions', 'memories', 'skills'].includes(base));
}

export function describeVendor(vendor: Vendor): string {
  return VENDOR_NAMES[vendor];
}
