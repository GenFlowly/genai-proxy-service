import fs from 'fs';
import path from 'path';
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite';
import { forEachJsonl } from '../jsonl';
import { emptyCounts, McpProposal, SourceInfo } from '../model';
import { guardedFs, GuardedFs, mayRead, NeverReadError } from '../neverRead';
import type { VendorHomes } from '../paths';
import { withSqliteCopy, tableNames } from '../sqliteCopy';
import type { WorkspaceRecord } from '../store';
import { CodexRollout } from './codexRollout';
import { ImportContext, Importer, ImportTally, titleFrom } from './types';

const VENDOR = 'codex';
const ROLLOUT = /^rollout-.*\.jsonl$/i;
const NOTE = /\.md$/i;
/** The database files this importer knows; another number means a Codex whose layout hasn't been checked. */
const STATE_DB = 'state_5.sqlite';
const MEMORIES_DB = 'memories_1.sqlite';
const VERSIONED_DB = /^(state|memories)_(\d+)\.sqlite$/;
const SESSION_DIRS = ['sessions', 'archived_sessions'];
/** How far into a rollout to look for the folder it ran in. */
const CWD_LINES = 50;

class UnsupportedDatabase extends Error {
  override name = 'CODEX_DB_VERSION_UNSUPPORTED';
}

class RolloutMissing extends Error {
  override name = 'CODEX_ROLLOUT_MISSING';
}

class StopReading extends Error {}

// A TOML reader for the subset Codex's config.toml uses: tables, dotted and quoted keys, strings,
// numbers, booleans, arrays over several lines and inline tables. A statement it can't read is skipped.

export type TomlValue = string | number | boolean | TomlValue[] | { [key: string]: TomlValue };
export type TomlTable = { [key: string]: TomlValue };

class TomlReader {
  private at = 0;

  constructor(private readonly text: string) {}

  read(): TomlTable {
    const root: TomlTable = {};
    let current = root;
    while (this.at < this.text.length) {
      this.skipBlank();
      if (this.at >= this.text.length) break;
      const start = this.at;
      try {
        if (this.text[this.at] === '[') {
          const array = this.text.startsWith('[[', this.at);
          this.at += array ? 2 : 1;
          const keys = this.keyPath();
          this.expect(array ? ']]' : ']');
          current = this.table(root, keys, array);
        } else {
          const keys = this.keyPath();
          this.expect('=');
          const value = this.value();
          this.assign(current, keys, value);
        }
        this.endOfLine();
      } catch {
        this.at = Math.max(start + 1, this.at);
        this.skipLine();
      }
    }
    return root;
  }

  private table(root: TomlTable, keys: string[], array: boolean): TomlTable {
    let node = root;
    for (const [i, key] of keys.entries()) {
      const last = i === keys.length - 1;
      const existing = node[key];
      if (last && array) {
        const list = Array.isArray(existing) ? existing : (node[key] = []);
        const fresh: TomlTable = {};
        list.push(fresh);
        return fresh;
      }
      if (Array.isArray(existing)) {
        const tail = existing[existing.length - 1];
        if (tail && typeof tail === 'object' && !Array.isArray(tail)) {
          node = tail;
          continue;
        }
      }
      if (existing && typeof existing === 'object' && !Array.isArray(existing)) node = existing;
      else node = node[key] = {};
    }
    return node;
  }

  private assign(table: TomlTable, keys: string[], value: TomlValue): void {
    let node = table;
    for (const key of keys.slice(0, -1)) {
      const existing = node[key];
      node = existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : (node[key] = {});
    }
    node[keys[keys.length - 1]] = value;
  }

  private keyPath(): string[] {
    const keys: string[] = [];
    for (;;) {
      this.skipSpaces();
      const c = this.text[this.at];
      if (c === '"' || c === "'") keys.push(this.string());
      else {
        const match = /^[A-Za-z0-9_-]+/.exec(this.text.slice(this.at));
        if (!match) throw new Error('key');
        keys.push(match[0]);
        this.at += match[0].length;
      }
      this.skipSpaces();
      if (this.text[this.at] !== '.') return keys;
      this.at++;
    }
  }

  private value(): TomlValue {
    this.skipSpaces();
    const c = this.text[this.at];
    if (c === '"' || c === "'") return this.string();
    if (c === '[') return this.array();
    if (c === '{') return this.inlineTable();
    const match = /^[^\s,\]}#]+/.exec(this.text.slice(this.at));
    if (!match) throw new Error('value');
    this.at += match[0].length;
    const raw = match[0];
    if (raw === 'true') return true;
    if (raw === 'false') return false;
    const number = Number(raw.replace(/_/g, ''));
    if (/^[+-]?(\d|0x|0o|0b)/.test(raw) && !Number.isNaN(number)) return number;
    return raw;
  }

  private string(): string {
    const quote = this.text[this.at];
    const triple = this.text.startsWith(quote.repeat(3), this.at);
    const closer = triple ? quote.repeat(3) : quote;
    this.at += closer.length;
    if (triple && this.text[this.at] === '\n') this.at++;
    let out = '';
    while (this.at < this.text.length) {
      if (this.text.startsWith(closer, this.at)) {
        this.at += closer.length;
        return out;
      }
      const c = this.text[this.at++];
      if (quote === '"' && c === '\\') {
        const e = this.text[this.at++];
        if (e === 'n') out += '\n';
        else if (e === 't') out += '\t';
        else if (e === 'r') out += '\r';
        else if (e === 'u' || e === 'U') {
          const width = e === 'u' ? 4 : 8;
          out += String.fromCodePoint(parseInt(this.text.slice(this.at, this.at + width), 16));
          this.at += width;
        } else if (e === '\n' && triple) this.skipBlank();
        else out += e;
      } else if (!triple && c === '\n') throw new Error('unterminated string');
      else out += c;
    }
    throw new Error('unterminated string');
  }

  private array(): TomlValue[] {
    this.expect('[');
    const items: TomlValue[] = [];
    for (;;) {
      this.skipBlank();
      if (this.text[this.at] === ']') {
        this.at++;
        return items;
      }
      items.push(this.value());
      this.skipBlank();
      if (this.text[this.at] === ',') this.at++;
    }
  }

  private inlineTable(): TomlTable {
    this.expect('{');
    const table: TomlTable = {};
    for (;;) {
      this.skipBlank();
      if (this.text[this.at] === '}') {
        this.at++;
        return table;
      }
      const keys = this.keyPath();
      this.expect('=');
      this.assign(table, keys, this.value());
      this.skipBlank();
      if (this.text[this.at] === ',') this.at++;
    }
  }

  private expect(token: string): void {
    this.skipSpaces();
    if (!this.text.startsWith(token, this.at)) throw new Error(`expected ${token}`);
    this.at += token.length;
  }

  private endOfLine(): void {
    this.skipSpaces();
    if (this.text[this.at] === '#') this.skipLine();
    else if (this.at < this.text.length && this.text[this.at] !== '\n' && this.text[this.at] !== '\r') throw new Error('trailing text');
  }

  private skipSpaces(): void {
    while (this.at < this.text.length && (this.text[this.at] === ' ' || this.text[this.at] === '\t')) this.at++;
  }

  /** Whitespace, newlines and comments. */
  private skipBlank(): void {
    for (;;) {
      while (this.at < this.text.length && /\s/.test(this.text[this.at])) this.at++;
      if (this.text[this.at] !== '#') return;
      this.skipLine();
    }
  }

  private skipLine(): void {
    while (this.at < this.text.length && this.text[this.at] !== '\n') this.at++;
    if (this.at < this.text.length) this.at++;
  }
}

export function parseToml(text: string): TomlTable {
  return new TomlReader(text.replace(/\r\n/g, '\n')).read();
}

function stringMap(value: TomlValue | undefined): Record<string, string> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter(([, v]) => typeof v !== 'object').map(([k, v]) => [k, String(v)]);
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** The MCP servers in config.toml (`[mcp_servers.<name>]`). Nothing else there is taken. */
export function codexProposals(text: string, sourcePath: string): McpProposal[] {
  const servers = parseToml(text).mcp_servers;
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return [];
  const proposals: McpProposal[] = [];
  for (const [name, raw] of Object.entries(servers)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const proposal: McpProposal = { id: `${VENDOR}:${name}`, vendor: VENDOR, name, sourcePath };
    if (typeof raw.command === 'string') {
      proposal.command = raw.command;
      proposal.args = Array.isArray(raw.args) ? raw.args.map(String) : [];
      const env = stringMap(raw.env);
      if (env) proposal.env = env;
    } else if (typeof raw.url === 'string') {
      proposal.url = raw.url;
      const headers = stringMap(raw.http_headers);
      if (headers) proposal.headers = headers;
    } else continue;
    proposals.push(proposal);
  }
  return proposals;
}

/** What the importer reads of a row in the threads table. */
interface ThreadRow {
  id: string;
  rolloutPath: string;
  cwd: string | null;
  title: string;
  firstUserMessage: string;
  model: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

/** A memory Codex distilled from one thread (memories_1.sqlite, stage1_outputs). */
interface MemoryRow {
  threadId: string;
  rawMemory: string;
  summary: string;
  sourceUpdatedAt: number;
}

const text = (value: SQLOutputValue | undefined): string => (value === null || value === undefined ? '' : String(value));

/** Codex keeps seconds in created_at and milliseconds in created_at_ms; either gives the instant. */
function instant(ms: SQLOutputValue | undefined, seconds: SQLOutputValue | undefined): string | null {
  const value = typeof ms === 'number' ? ms : typeof ms === 'bigint' ? Number(ms) : typeof seconds === 'number' ? seconds * 1000 : typeof seconds === 'bigint' ? Number(seconds) * 1000 : null;
  return value && Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function readThreads(db: DatabaseSync): ThreadRow[] {
  if (!tableNames(db).includes('threads')) return [];
  return db.prepare('select * from threads').all().map((row) => ({
    id: text(row.id),
    rolloutPath: text(row.rollout_path),
    cwd: text(row.cwd) || null,
    title: text(row.name) || text(row.title),
    firstUserMessage: text(row.first_user_message) || text(row.preview),
    model: text(row.model) || null,
    createdAt: instant(row.created_at_ms, row.created_at),
    updatedAt: instant(row.updated_at_ms, row.updated_at),
  }));
}

function readMemories(db: DatabaseSync): MemoryRow[] {
  if (!tableNames(db).includes('stage1_outputs')) return [];
  return db.prepare('select thread_id, raw_memory, rollout_summary, source_updated_at from stage1_outputs').all().map((row) => ({
    threadId: text(row.thread_id),
    rawMemory: text(row.raw_memory),
    summary: text(row.rollout_summary),
    sourceUpdatedAt: Number(row.source_updated_at ?? 0),
  }));
}

/** Every rollout under the session folders, newest folders last. */
function rolloutFiles(g: GuardedFs, home: string): string[] {
  const found: string[] = [];
  const walk = (dir: string) => {
    for (const name of g.readdir(dir).sort()) {
      const item = path.join(dir, name);
      const stat = g.stat(item);
      if (stat?.isDirectory()) walk(item);
      else if (stat && ROLLOUT.test(name)) found.push(item);
    }
  };
  for (const dir of SESSION_DIRS) walk(path.join(home, dir));
  return found;
}

/**
 * Where a thread's rollout is now: the recorded path, or the same file under this home when the
 * home moved (the row keeps the absolute path it had).
 */
function locateRollout(g: GuardedFs, home: string, recorded: string): string | null {
  const absolute = path.isAbsolute(recorded) ? recorded : path.join(home, recorded);
  if (g.stat(absolute)?.isFile()) return absolute;
  const tail = /(?:^|\/)((?:archived_)?sessions\/.+)$/.exec(recorded);
  if (tail) {
    const relocated = path.join(home, tail[1]);
    if (g.stat(relocated)?.isFile()) return relocated;
  }
  return null;
}

/** The versioned databases in the home, and which of them this importer knows. */
function databases(g: GuardedFs, home: string): { known: Record<'state' | 'memories', string | null>; unknown: string[] } {
  const known: Record<'state' | 'memories', string | null> = { state: null, memories: null };
  const unknown: string[] = [];
  for (const name of g.readdir(home)) {
    const match = VERSIONED_DB.exec(name);
    if (!match) continue;
    const file = path.join(home, name);
    if (name === STATE_DB) known.state = file;
    else if (name === MEMORIES_DB) known.memories = file;
    else unknown.push(file);
  }
  return { known, unknown };
}

function openCopy<T>(home: string, file: string, fn: (db: DatabaseSync) => T): T {
  return withSqliteCopy(file, fn, (target) => {
    if (!mayRead(VENDOR, home, target)) throw new NeverReadError(target);
  });
}

function summaryLine(summary: string): string {
  const line = summary.split('\n').map((l) => l.trim()).find(Boolean) ?? '';
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/**
 * Imports what Codex keeps in ~/.codex (or CODEX_HOME): every thread with its rollout, the
 * memories it distilled, the global AGENTS.md, the skills, and the MCP servers in config.toml.
 * The sign-in, the logs, the caches and the lock files are never opened (neverRead.ts). Codex's
 * databases are read from a copy, never the files it has open.
 */
export function createCodexImporter(): Importer {
  return {
    vendor: VENDOR,

    async detect(homes: VendorHomes): Promise<SourceInfo> {
      const home = homes.codex;
      const counts = emptyCounts();
      const found = fs.existsSync(home) && fs.statSync(home).isDirectory();
      if (!found) return { vendor: VENDOR, found: false, path: home, counts };
      const g = guardedFs(VENDOR, home);
      const { known, unknown } = databases(g, home);
      let threads = 0;
      if (known.state) {
        try {
          threads = openCopy(home, known.state, (db) => readThreads(db).length);
        } catch {
          threads = 0;
        }
      }
      counts.conversations = threads || rolloutFiles(g, home).length;
      counts.notes = g.readdir(path.join(home, 'memories')).filter((name) => NOTE.test(name)).length;
      if (known.memories) {
        try {
          counts.notes += openCopy(home, known.memories, (db) => readMemories(db).length);
        } catch {
          // A database that won't open counts nothing.
        }
      }
      if (g.exists(path.join(home, 'AGENTS.md'))) counts.instructions = 1;
      counts.skills = skillDirs(g, home).length;
      const config = path.join(home, 'config.toml');
      if (g.exists(config)) counts.mcpServers = codexProposals(g.readFile(config), config).length;
      const note = unknown.length ? `Codex's ${unknown.map((f) => path.basename(f)).join(' and ')} is a layout this version doesn't know; its threads or memories can't be imported yet.` : undefined;
      return { vendor: VENDOR, found: true, path: home, counts, ...(note && { note }) };
    },

    async run(context: ImportContext) {
      const { store, homes } = context;
      const home = homes.codex;
      const g = guardedFs(VENDOR, home);
      const tally = new ImportTally(VENDOR, context);
      const now = () => context.now().toISOString();
      const { known, unknown } = databases(g, home);
      for (const file of unknown) tally.error(file, new UnsupportedDatabase(`${path.basename(file)} is a Codex layout this importer doesn't know`));

      let threads: ThreadRow[] = [];
      if (known.state) {
        try {
          threads = openCopy(home, known.state, readThreads);
        } catch (error) {
          tally.error(known.state, error);
        }
      }
      const threadsById = new Map(threads.map((t) => [t.id, t]));

      const located = new Map<string, string | null>();
      for (const thread of threads) located.set(thread.id, locateRollout(g, home, thread.rolloutPath));
      const referenced = new Set([...located.values()].filter((f): f is string => !!f));
      const orphans = rolloutFiles(g, home).filter((file) => !referenced.has(file));
      tally.total = threads.length + orphans.length;
      tally.report('threads');

      const records = new Map<string, WorkspaceRecord>();
      const recordFor = (folder: string | null): WorkspaceRecord => {
        const key = folder ?? '';
        let record = records.get(key);
        if (!record) {
          record = store.workspace(folder);
          records.set(key, record);
        }
        return record;
      };

      const peekFolder = async (file: string): Promise<string | null> => {
        let folder: string | null = null;
        let lines = 0;
        await forEachJsonl(file, (value) => {
          lines++;
          const line = value as { type?: unknown; payload?: { cwd?: unknown } } | null;
          if (line && typeof line === 'object' && (line.type === 'session_meta' || line.type === 'turn_context') && typeof line.payload?.cwd === 'string') folder = line.payload.cwd;
          if (folder || lines >= CWD_LINES) throw new StopReading();
        }).catch((error) => {
          if (!(error instanceof StopReading)) throw error;
        });
        return folder;
      };

      const importRollout = async (file: string, thread: ThreadRow | null): Promise<void> => {
        const stat = g.stat(file);
        if (!stat) throw new RolloutMissing(`${file} is gone`);
        if (store.index.hasFile(VENDOR, file, stat.size, stat.mtimeMs)) {
          tally.skipped++;
          return;
        }
        const folder = thread?.cwd ?? (await peekFolder(file));
        const record = recordFor(folder);
        const rawPath = store.rawPath(record, VENDOR, path.basename(file));
        const copied = await g.copyFile(file, rawPath);
        tally.bytes += copied.bytes;
        const rollout = new CodexRollout();
        const stats = await forEachJsonl(rawPath, (value) => rollout.record(value));
        if (stats.bad) context.log('rollout lines skipped', { vendor: VENDOR, path: file, bad: stats.bad });
        const vendorId = thread?.id ?? rollout.id ?? path.basename(file, '.jsonl').replace(/^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-/, '');
        const id = `${VENDOR}:${vendorId}`;
        const title = thread ? titleFrom(thread.title || thread.firstUserMessage, '') : null;
        store.index.upsertConversation(rollout.toRecord(id, vendorId, record.id, rawPath, { title, startedAt: thread?.createdAt, endedAt: thread?.updatedAt, model: thread?.model }), now());
        store.index.recordFile({ vendor: VENDOR, sourcePath: file, size: stat.size, mtimeMs: stat.mtimeMs, sha256: copied.sha256, copiedTo: rawPath, conversationId: id, kind: 'conversations' });
        tally.counts.conversations++;
      };

      for (const thread of threads) {
        if (context.cancelled()) return tally.summary(true);
        const file = located.get(thread.id) ?? null;
        try {
          if (!file) throw new RolloutMissing(`${thread.rolloutPath} is gone`);
          await importRollout(file, thread);
        } catch (error) {
          tally.error(file ?? thread.rolloutPath, error);
        } finally {
          tally.done++;
          tally.report('threads');
        }
      }
      for (const file of orphans) {
        if (context.cancelled()) return tally.summary(true);
        try {
          await importRollout(file, null);
        } catch (error) {
          tally.error(file, error);
        } finally {
          tally.done++;
          tally.report('threads');
        }
      }

      tally.report('memory');
      const memoriesDir = path.join(home, 'memories');
      for (const name of g.readdir(memoriesDir).filter((n) => NOTE.test(n))) {
        if (context.cancelled()) return tally.summary(true);
        const file = path.join(memoriesDir, name);
        try {
          const stat = g.stat(file);
          if (!stat) continue;
          if (store.index.hasFile(VENDOR, file, stat.size, stat.mtimeMs)) {
            tally.skipped++;
            continue;
          }
          const written = store.writeNote(store.notesDir(store.global, 'memory'), g.readFile(file), { vendor: VENDOR, path: file }, { fileName: `codex-${name}`, name: name.replace(NOTE, ''), importedAt: now() });
          store.index.recordFile({ vendor: VENDOR, sourcePath: file, size: stat.size, mtimeMs: stat.mtimeMs, sha256: null, copiedTo: written, conversationId: null, kind: 'notes' });
          tally.counts.notes++;
          tally.bytes += stat.size;
        } catch (error) {
          tally.error(file, error);
        }
      }
      if (known.memories) {
        let memories: MemoryRow[] = [];
        try {
          memories = openCopy(home, known.memories, readMemories);
        } catch (error) {
          tally.error(known.memories, error);
        }
        for (const memory of memories) {
          if (context.cancelled()) return tally.summary(true);
          const source = `${known.memories}#${memory.threadId}`;
          try {
            if (!memory.rawMemory.trim()) continue;
            if (store.index.hasFile(VENDOR, source, memory.rawMemory.length, memory.sourceUpdatedAt)) {
              tally.skipped++;
              continue;
            }
            const thread = threadsById.get(memory.threadId);
            const record = thread ? recordFor(thread.cwd) : store.global;
            const name = (thread && titleFrom(thread.title || thread.firstUserMessage, '')) || `Codex thread ${memory.threadId.slice(0, 8)}`;
            const written = store.writeNote(store.notesDir(record, 'memory'), memory.rawMemory, { vendor: VENDOR, path: source },
              { fileName: `codex-memory-${memory.threadId}.md`, name, description: summaryLine(memory.summary), importedAt: now() });
            store.index.recordFile({ vendor: VENDOR, sourcePath: source, size: memory.rawMemory.length, mtimeMs: memory.sourceUpdatedAt, sha256: null, copiedTo: written, conversationId: thread ? `${VENDOR}:${thread.id}` : null, kind: 'notes' });
            tally.counts.notes++;
          } catch (error) {
            tally.error(source, error);
          }
        }
      }

      tally.report('instructions');
      const agentsMd = path.join(home, 'AGENTS.md');
      const agentsStat = g.stat(agentsMd);
      if (agentsStat) {
        try {
          if (store.index.hasFile(VENDOR, agentsMd, agentsStat.size, agentsStat.mtimeMs)) tally.skipped++;
          else {
            const written = store.writeNote(store.notesDir(store.global, 'instructions'), g.readFile(agentsMd), { vendor: VENDOR, path: agentsMd },
              { fileName: 'codex-AGENTS.md', name: 'AGENTS.md', description: "Codex's global instructions", importedAt: now() });
            store.index.recordFile({ vendor: VENDOR, sourcePath: agentsMd, size: agentsStat.size, mtimeMs: agentsStat.mtimeMs, sha256: null, copiedTo: written, conversationId: null, kind: 'instructions' });
            tally.counts.instructions++;
          }
        } catch (error) {
          tally.error(agentsMd, error);
        }
      }

      tally.report('skills');
      for (const dir of skillDirs(g, home)) {
        if (context.cancelled()) return tally.summary(true);
        const manifest = path.join(dir, 'SKILL.md');
        const stat = g.stat(manifest);
        if (!stat) continue;
        try {
          if (store.index.hasFile(VENDOR, manifest, stat.size, stat.mtimeMs)) {
            tally.skipped++;
            continue;
          }
          const destination = path.join(store.global.dir, 'skills', path.basename(dir));
          fs.rmSync(destination, { recursive: true, force: true });
          store.copyTree(dir, destination);
          fs.writeFileSync(path.join(destination, '.unbiase-source'), `${VENDOR} ${dir}\n`);
          store.index.recordFile({ vendor: VENDOR, sourcePath: manifest, size: stat.size, mtimeMs: stat.mtimeMs, sha256: null, copiedTo: destination, conversationId: null, kind: 'skills' });
          tally.counts.skills++;
        } catch (error) {
          tally.error(dir, error);
        }
      }

      tally.report('mcp');
      const config = path.join(home, 'config.toml');
      if (g.exists(config)) {
        try {
          const toml = g.readFile(config);
          const parsed = parseToml(toml);
          const proposals = codexProposals(toml, config);
          const adopted = new Map(store.proposals(VENDOR).filter((p) => p.adoptedAs).map((p) => [p.id, p.adoptedAs!]));
          store.writeProposals(VENDOR, proposals.map((p) => (adopted.has(p.id) ? { ...p, adoptedAs: adopted.get(p.id) } : p)));
          tally.counts.mcpServers = proposals.length;
          context.log('codex config read', { vendor: VENDOR, path: config, model: typeof parsed.model === 'string' ? parsed.model : null, effort: typeof parsed.model_reasoning_effort === 'string' ? parsed.model_reasoning_effort : null, mcpServers: proposals.length });
        } catch (error) {
          tally.error(config, error);
        }
      }

      tally.report('done');
      return tally.summary();
    },
  };
}

/** The person's skills: each visible folder under skills/ with a SKILL.md. Codex's own live under skills/.system. */
function skillDirs(g: GuardedFs, home: string): string[] {
  const skills = path.join(home, 'skills');
  return g.readdir(skills).filter((name) => !name.startsWith('.') && g.exists(path.join(skills, name, 'SKILL.md'))).sort().map((name) => path.join(skills, name));
}
