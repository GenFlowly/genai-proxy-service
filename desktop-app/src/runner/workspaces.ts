import fs from 'fs';
import path from 'path';
import { JsonFile } from './jsonFile';

export interface Workspace {
  name: string;
  folder: string;
}

/**
 * Which folder on this Mac each workspace name means. Only the folders are kept here; everything
 * else about a run lives in our app.
 */
export class Workspaces {
  private readonly file: JsonFile<{ workspaces?: Record<string, string> }>;
  private readonly listeners: (() => void)[] = [];

  constructor(filePath: string) {
    this.file = new JsonFile(filePath, () => ({}));
  }

  list(): Workspace[] {
    return Object.entries(this.all()).map(([name, folder]) => ({ name, folder })).sort((a, b) => a.name.localeCompare(b.name));
  }

  folder(name: string): string | undefined {
    return this.all()[name];
  }

  /**
   * The name a folder goes by: the one it is kept under, or a new one from its last part, made
   * unique against the names here (`site`, then `site 2`, `site 3`…).
   */
  nameFor(folder: string): string {
    const all = this.all();
    const kept = Object.keys(all).find((name) => all[name] === folder);
    if (kept) return kept;
    const base = path.basename(folder) || 'folder';
    let name = base;
    for (let n = 2; name in all; n++) name = `${base} ${n}`;
    return name;
  }

  set(name: string, folder: string): void {
    this.save({ ...this.all(), [name]: folder });
  }

  forget(name: string): void {
    const rest = this.all();
    delete rest[name];
    this.save(rest);
  }

  /** Calls the listener after each change, until the returned function is called. */
  onChange(listener: () => void): () => void {
    this.listeners.push(listener);
    return () => {
      const index = this.listeners.indexOf(listener);
      if (index >= 0) this.listeners.splice(index, 1);
    };
  }

  private all(): Record<string, string> {
    const workspaces = this.file.read().workspaces;
    return workspaces && typeof workspaces === 'object' ? workspaces : {};
  }

  private save(workspaces: Record<string, string>): void {
    this.file.write({ workspaces });
    for (const listener of this.listeners) listener();
  }
}

/** Whether the folder is still there. */
export function folderExists(folder: string): boolean {
  try {
    return fs.statSync(folder).isDirectory();
  } catch {
    return false;
  }
}
