import fs from 'fs';
import path from 'path';
import { JsonFile } from '../runner/jsonFile';
import { Frontmatter, parseNote, serializeNote, withFields } from './frontmatter';
import { HistoryIndex } from './historyIndex';
import { ConversationVendor, Counts, emptyCounts, ImportSummary, McpProposal, NoteInfo, Vendor, VENDORS, WorkspaceSummary } from './model';
import { AgentDataPaths, folderId, OTHER_FOLDER_ID } from './paths';

export const STORE_VERSION = 1;

export interface StoreFile {
  version: number;
  imports: ImportSummary[];
  sources: Partial<Record<Vendor, { lastImportAt: string }>>;
  /** The vendors an import is running for; still set at launch, it was cut off by a quit. */
  importing?: Vendor[];
  /** The Terminal switch (UA-397): on, and when the vendor copies were made. */
  terminalSwitch?: { on: boolean; copiedAt?: string };
  /** Review each run for learnings (UA-404): off until turned on in Settings. */
  reviewRuns?: boolean;
  /** Let runs search past work (UA-477): the default for folders without a setting of their own; on when unset. */
  recall?: boolean;
}

/** The recall switch as it stands for a folder: what applies, the global default, and the folder's own setting when it has one. */
export interface RecallSetting {
  on: boolean;
  default: boolean;
  override: boolean | null;
}

export class StoreTooNew extends Error {}

/** One real folder's part of the agent data folder. */
export interface WorkspaceRecord {
  id: string;
  /** The folder's path, or null for "other folders". */
  path: string | null;
  dir: string;
}

interface FolderFile {
  path: string | null;
  names: string[];
  createdAt: string;
  /** The folder's own recall switch (UA-477); unset, the store's default applies. */
  recall?: boolean;
}

/** Where a note came from, written into its frontmatter. */
export interface NoteSource {
  vendor: Vendor | 'unbiase';
  path: string;
}

const NOTE_FILE = /\.md$/i;

/** A folder's real path when it is there; the path as given when it is gone. */
function realFolder(folder: string): string {
  try {
    return fs.realpathSync(folder);
  } catch {
    return folder;
  }
}

function fileName(name: string): string {
  return name.replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 120) || 'note';
}

/**
 * The agent data folder: the canonical copy of everything imported from the coding tools on this
 * Mac and everything the coding runs leave behind. Notes are markdown files, conversations are raw
 * copies plus rows in the index, and store.json records the imports. Every write goes through here.
 */
export class AgentDataStore {
  readonly paths: AgentDataPaths;
  private readonly file: JsonFile<StoreFile>;
  private indexInstance: HistoryIndex | null = null;
  private readonly listeners: (() => void)[] = [];

  constructor(root: string) {
    this.paths = new AgentDataPaths(root);
    this.file = new JsonFile<StoreFile>(this.paths.storeFile, () => ({ version: STORE_VERSION, imports: [], sources: {} }));
    const current = this.file.read();
    if (typeof current.version === 'number' && current.version > STORE_VERSION) throw new StoreTooNew(`The agent data folder was made by a newer Unbiase Code (version ${current.version}).`);
    if (!fs.existsSync(this.paths.storeFile)) this.file.write({ version: STORE_VERSION, imports: [], sources: {} });
    else if (current.version !== STORE_VERSION) this.file.write(this.migrate(current));
  }

  private migrate(old: Partial<StoreFile>): StoreFile {
    return {
      version: STORE_VERSION, imports: old.imports ?? [], sources: old.sources ?? {},
      ...(old.importing && { importing: old.importing }), ...(old.terminalSwitch && { terminalSwitch: old.terminalSwitch }),
      ...(old.reviewRuns !== undefined && { reviewRuns: old.reviewRuns }), ...(old.recall !== undefined && { recall: old.recall }),
    };
  }

  get index(): HistoryIndex {
    this.indexInstance ??= new HistoryIndex(this.paths.indexFile);
    return this.indexInstance;
  }

  close(): void {
    this.indexInstance?.close();
    this.indexInstance = null;
  }

  read(): StoreFile {
    return this.file.read();
  }

  /** Whether a finished run is followed by a review pass that keeps learned notes (UA-404). */
  reviewRuns(): boolean {
    return this.file.read().reviewRuns === true;
  }

  setReviewRuns(on: boolean): boolean {
    this.update((store) => ({ ...store, reviewRuns: on }));
    return on;
  }

  /** Whether runs in a folder may search past work with the recall tools (UA-477): its own switch, else the default. */
  recallOn(folder: string): boolean {
    return this.recallSetting(folder).on;
  }

  /** The recall switch for a folder, or with null the global default alone. */
  recallSetting(folder: string | null): RecallSetting {
    const fallback = this.file.read().recall !== false;
    if (folder === null) return { on: fallback, default: fallback, override: null };
    const own = this.folderFile(this.workspace(folder)).read().recall;
    const override = typeof own === 'boolean' ? own : null;
    return { on: override ?? fallback, default: fallback, override };
  }

  /** Sets a folder's recall switch (null clears it, so the default applies again), or with a null folder the default itself. */
  setRecallSetting(folder: string | null, on: boolean | null): RecallSetting {
    if (folder === null) {
      this.update((store) => {
        const next = { ...store };
        if (on === null) delete next.recall;
        else next.recall = on;
        return next;
      });
    } else {
      const file = this.folderFile(this.workspace(folder));
      const next = { ...file.read() };
      if (on === null) delete next.recall;
      else next.recall = on;
      file.write(next);
      this.changed();
    }
    return this.recallSetting(folder);
  }

  update(fn: (store: StoreFile) => StoreFile): StoreFile {
    const next = fn(this.file.read());
    this.file.write(next);
    this.changed();
    return next;
  }

  recordImport(summary: ImportSummary): void {
    this.update((store) => ({
      ...store,
      imports: [...store.imports.slice(-49), summary],
      sources: { ...store.sources, [summary.vendor]: { lastImportAt: summary.finishedAt } },
    }));
  }

  onChange(listener: () => void): () => void {
    this.listeners.push(listener);
    return () => {
      const at = this.listeners.indexOf(listener);
      if (at >= 0) this.listeners.splice(at, 1);
    };
  }

  changed(): void {
    for (const listener of this.listeners) listener();
  }

  /** The record for a folder, made if new; null is the "other folders" record. */
  workspace(folder: string | null, name?: string): WorkspaceRecord {
    const id = folder ? folderId(folder) : OTHER_FOLDER_ID;
    const real = folder ? realFolder(folder) : null;
    const dir = this.paths.workspace(id);
    const file = new JsonFile<FolderFile>(path.join(dir, 'folder.json'), () => ({ path: real, names: [], createdAt: new Date().toISOString() }));
    const current = file.read();
    const names = name && !current.names.includes(name) ? [...current.names, name] : current.names;
    if (!fs.existsSync(path.join(dir, 'folder.json')) || names !== current.names) file.write({ ...current, path: current.path ?? real, names });
    for (const sub of ['memory', path.join('memory', 'learned'), 'instructions', 'skills', 'history']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    return { id, path: current.path ?? real, dir };
  }

  workspaces(): WorkspaceRecord[] {
    if (!fs.existsSync(this.paths.workspaces)) return [];
    return fs.readdirSync(this.paths.workspaces)
      .filter((id) => fs.existsSync(path.join(this.paths.workspace(id), 'folder.json')))
      .map((id) => {
        const info = this.folderFile({ id, path: null, dir: this.paths.workspace(id) }).read();
        return { id, path: info.path, dir: this.paths.workspace(id) };
      });
  }

  workspaceNames(record: WorkspaceRecord): string[] {
    return this.folderFile(record).read().names;
  }

  private folderFile(record: WorkspaceRecord): JsonFile<FolderFile> {
    return new JsonFile<FolderFile>(path.join(record.dir, 'folder.json'), () => ({ path: null, names: [], createdAt: '' }));
  }

  /** The global folders, for what belongs to no one folder. */
  get global(): WorkspaceRecord {
    const dir = this.paths.global;
    for (const sub of ['memory', 'instructions', 'skills', 'mcp']) fs.mkdirSync(path.join(dir, sub), { recursive: true });
    return { id: 'global', path: null, dir };
  }

  notesDir(record: WorkspaceRecord, kind: 'memory' | 'learned' | 'instructions'): string {
    return kind === 'learned' ? path.join(record.dir, 'memory', 'learned') : path.join(record.dir, kind);
  }

  listNotes(dir: string): NoteInfo[] {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((name) => NOTE_FILE.test(name))
      .map((name) => {
        const file = path.join(dir, name);
        const stat = fs.statSync(file);
        const { frontmatter } = parseNote(fs.readFileSync(file, 'utf8'));
        return {
          path: file,
          name: frontmatter?.fields.name ?? name.replace(NOTE_FILE, ''),
          description: frontmatter?.fields.description ?? '',
          source: frontmatter?.fields.source ?? null,
          modifiedAt: stat.mtime.toISOString(),
          bytes: stat.size,
        };
      })
      .sort((a, b) => (a.name === 'MEMORY' ? -1 : b.name === 'MEMORY' ? 1 : b.modifiedAt.localeCompare(a.modifiedAt)));
  }

  /**
   * Writes a note into a folder, keeping any frontmatter it came with and adding where it came from.
   * The file name is kept when given; otherwise it's made from the name.
   */
  writeNote(dir: string, text: string, source: NoteSource, options: { fileName?: string; name?: string; description?: string; importedAt?: string } = {}): string {
    const parsed = parseNote(text);
    const fields: Record<string, string> = {
      ...(options.name && !parsed.frontmatter?.fields.name && { name: options.name }),
      ...(options.description && !parsed.frontmatter?.fields.description && { description: options.description }),
      source: `${source.vendor} ${source.path}`,
      importedAt: options.importedAt ?? new Date().toISOString(),
    };
    const frontmatter: Frontmatter = withFields(parsed.frontmatter, fields);
    const name = options.fileName ?? `${fileName(frontmatter.fields.name ?? 'note')}.md`;
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, name);
    const temporary = `${target}.tmp`;
    fs.writeFileSync(temporary, serializeNote(frontmatter, parsed.body), { mode: 0o600 });
    fs.renameSync(temporary, target);
    return target;
  }

  /** Deletes a note, which must be one of the store's. */
  deleteNote(file: string): boolean {
    const real = path.resolve(file);
    if (!real.startsWith(`${this.paths.root}${path.sep}`) || !NOTE_FILE.test(real) || !fs.existsSync(real)) return false;
    fs.rmSync(real);
    this.changed();
    return true;
  }

  /** Where a vendor's raw copy of a conversation goes in a workspace record. */
  rawPath(record: WorkspaceRecord, vendor: ConversationVendor, name: string): string {
    return path.join(record.dir, 'history', vendor, name);
  }

  /** Copies a folder tree (skills), skipping links that lead outside it. */
  copyTree(source: string, destination: string): number {
    const root = fs.realpathSync(source);
    let files = 0;
    const walk = (from: string, to: string) => {
      fs.mkdirSync(to, { recursive: true });
      for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
        const item = path.join(from, entry.name);
        if (entry.isSymbolicLink()) {
          let real: string;
          try {
            real = fs.realpathSync(item);
          } catch {
            continue;
          }
          if (!real.startsWith(`${root}${path.sep}`)) continue;
          if (fs.statSync(real).isDirectory()) walk(real, path.join(to, entry.name));
          else {
            fs.copyFileSync(real, path.join(to, entry.name));
            files++;
          }
        } else if (entry.isDirectory()) walk(item, path.join(to, entry.name));
        else {
          fs.copyFileSync(item, path.join(to, entry.name));
          files++;
        }
      }
    };
    walk(root, destination);
    return files;
  }

  /** The skills in a folder: each subfolder with a SKILL.md. */
  listSkills(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((name) => fs.existsSync(path.join(dir, name, 'SKILL.md'))).sort();
  }

  private proposalsFile(vendor: Vendor): string {
    return path.join(this.global.dir, 'mcp', `${vendor}.json`);
  }

  writeProposals(vendor: Vendor, proposals: McpProposal[]): void {
    new JsonFile<McpProposal[]>(this.proposalsFile(vendor), () => []).write(proposals);
    this.changed();
  }

  proposals(vendor?: Vendor): McpProposal[] {
    return (vendor ? [vendor] : VENDORS).flatMap((v) => new JsonFile<McpProposal[]>(this.proposalsFile(v), () => []).read());
  }

  /** Marks a proposal as taken into Unbiase AI, with the server it became. */
  adoptProposal(id: string, serverId: string): void {
    for (const vendor of VENDORS) {
      const file = new JsonFile<McpProposal[]>(this.proposalsFile(vendor), () => []);
      const list = file.read();
      if (!list.some((p) => p.id === id)) continue;
      file.write(list.map((p) => (p.id === id ? { ...p, adoptedAs: serverId } : p)));
    }
    this.changed();
  }

  /** What the store holds for a workspace record. */
  summarize(record: WorkspaceRecord, conversationsByFolder = this.index.countsByFolder()): WorkspaceSummary {
    const counts: Counts = emptyCounts();
    counts.conversations = conversationsByFolder[record.id] ?? 0;
    counts.notes = this.listNotes(this.notesDir(record, 'memory')).length;
    counts.instructions = this.listNotes(this.notesDir(record, 'instructions')).length;
    counts.skills = this.listSkills(path.join(record.dir, 'skills')).length;
    return { id: record.id, path: record.path, names: record.id === 'global' ? [] : this.workspaceNames(record), counts, learnedNotes: this.listNotes(this.notesDir(record, 'learned')).length };
  }

  /**
   * Takes a vendor's imports out of the folder: its raw copies, the notes, instructions and skills
   * it brought, its proposals and its index rows. Nothing of another vendor's, and nothing a run wrote.
   */
  removeImported(vendor: Vendor): { files: number; conversations: number } {
    const conversations = this.index.countsByVendor()[vendor] ?? 0;
    const copies = this.index.deleteVendor(vendor);
    let files = 0;
    for (const copy of copies) {
      try {
        if (fs.existsSync(copy)) {
          fs.rmSync(copy, { recursive: true, force: true });
          files++;
        }
      } catch {
        // A copy already gone is fine.
      }
    }
    for (const record of [...this.workspaces(), this.global]) {
      for (const kind of ['memory', 'instructions'] as const) {
        for (const note of this.listNotes(this.notesDir(record, kind))) {
          if (note.source?.startsWith(`${vendor} `)) {
            fs.rmSync(note.path, { force: true });
            files++;
          }
        }
      }
      const skillsDir = path.join(record.dir, 'skills');
      for (const skill of this.listSkills(skillsDir)) {
        const marker = path.join(skillsDir, skill, '.unbiase-source');
        if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').startsWith(`${vendor} `)) {
          fs.rmSync(path.join(skillsDir, skill), { recursive: true, force: true });
          files++;
        }
      }
      const rawDir = path.join(record.dir, 'history', vendor);
      if (fs.existsSync(rawDir)) fs.rmSync(rawDir, { recursive: true, force: true });
    }
    fs.rmSync(this.proposalsFile(vendor), { force: true });
    this.update((store) => {
      const sources = { ...store.sources };
      delete sources[vendor];
      return { ...store, sources, imports: store.imports.filter((i) => i.vendor !== vendor) };
    });
    return { files, conversations };
  }
}
