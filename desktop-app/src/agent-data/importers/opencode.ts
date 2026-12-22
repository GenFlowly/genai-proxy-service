import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type { DatabaseSync } from 'node:sqlite';
import { emptyCounts, McpProposal, SourceInfo } from '../model';
import { guardedFs, GuardedFs, mayRead, NeverReadError } from '../neverRead';
import type { VendorHomes } from '../paths';
import { withSqliteCopy } from '../sqliteCopy';
import { convertSession, countSessions, exportSession, readProjects, readSessionRows, readSessions, SessionRow } from './opencodeSessions';
import { ImportContext, Importer, ImportTally } from './types';

const VENDOR = 'opencode';
const DB_FILE = 'opencode.db';
/** The config file, the .json spelling first since OpenCode reads that one when both exist. */
const CONFIG_FILES = ['opencode.json', 'opencode.jsonc'];
const GLOB = /[*?[\]{}]/;
const URL_LIKE = /^[a-z][a-z0-9+.-]*:\/\//i;

/** JSON as OpenCode accepts it: comments and trailing commas allowed. */
export function parseJsonc(text: string): unknown {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const c = text[i];
    if (inString) {
      out += c;
      if (c === '\\') {
        out += text[i + 1] ?? '';
        i += 2;
        continue;
      }
      if (c === '"') inString = false;
      i++;
      continue;
    }
    if (c === '"') {
      inString = true;
      out += c;
      i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if (c === ',') {
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === '}' || text[j] === ']') {
        i++;
        continue;
      }
    }
    out += c;
    i++;
  }
  return JSON.parse(out);
}

/** What the importer takes from opencode.json: the instructions, the MCP servers and the skill folders. Nothing else there is read. */
export interface OpenCodeConfig {
  path: string | null;
  instructions: string[];
  proposals: McpProposal[];
  skills: string[];
}

const strings = (value: unknown): Record<string, string> | undefined =>
  value && typeof value === 'object' ? Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, String(v)])) : undefined;

/** The MCP servers: under `mcp.servers` (OpenCode 2) or straight under `mcp` (OpenCode 1). */
export function configProposals(config: unknown, sourcePath: string): McpProposal[] {
  if (!config || typeof config !== 'object') return [];
  const mcp = (config as { mcp?: unknown }).mcp;
  if (!mcp || typeof mcp !== 'object') return [];
  const servers = (mcp as { servers?: unknown }).servers;
  const entries = servers && typeof servers === 'object' ? servers : mcp;
  const proposals: McpProposal[] = [];
  for (const [name, raw] of Object.entries(entries as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') continue;
    const server = raw as { type?: unknown; command?: unknown; environment?: unknown; url?: unknown; headers?: unknown };
    const proposal: McpProposal = { id: `${VENDOR}:${name}`, vendor: VENDOR, name, sourcePath };
    if (Array.isArray(server.command) && server.command.length) {
      const [command, ...args] = server.command.map(String);
      proposal.command = command;
      proposal.args = args;
      const env = strings(server.environment);
      if (env) proposal.env = env;
    } else if (typeof server.url === 'string') {
      proposal.url = server.url;
      const headers = strings(server.headers);
      if (headers) proposal.headers = headers;
    } else continue;
    proposals.push(proposal);
  }
  return proposals;
}

function expandHome(value: string, home: string): string {
  return value === '~' ? home : value.startsWith('~/') ? path.join(home, value.slice(2)) : value;
}

export function readOpenCodeConfig(g: GuardedFs, configDir: string): OpenCodeConfig {
  for (const name of CONFIG_FILES) {
    const file = path.join(configDir, name);
    if (!g.exists(file)) continue;
    const parsed = parseJsonc(g.readFile(file)) as { instructions?: unknown; skills?: unknown } | null;
    const list = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []);
    return { path: file, instructions: list(parsed?.instructions), proposals: configProposals(parsed, file), skills: list(parsed?.skills) };
  }
  return { path: null, instructions: [], proposals: [], skills: [] };
}

function within(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Which of the config's `instructions` are files to copy as global instructions: absolute paths
 * (or under ~) to files that exist outside every project folder. Globs, URLs, relative paths and
 * files inside a project belong to that project and are only noted.
 */
export function globalInstructionFiles(entries: string[], home: string, folders: string[], exists: (file: string) => boolean, note: (entry: string, why: string) => void = () => undefined): string[] {
  const files: string[] = [];
  for (const entry of entries) {
    if (URL_LIKE.test(entry)) {
      note(entry, 'url');
      continue;
    }
    if (GLOB.test(entry)) {
      note(entry, 'glob');
      continue;
    }
    const file = expandHome(entry, home);
    if (!path.isAbsolute(file)) {
      note(entry, 'relative');
      continue;
    }
    if (folders.some((folder) => within(folder, file))) {
      note(entry, 'in a project folder');
      continue;
    }
    if (!exists(file)) {
      note(entry, 'missing');
      continue;
    }
    files.push(file);
  }
  return files;
}

/** The skill folders: ~/.config/opencode/skills, and the local directories the config's `skills` names. */
function skillRoots(config: OpenCodeConfig, configDir: string, home: string): string[] {
  const roots = [path.join(configDir, 'skills')];
  for (const entry of config.skills) {
    if (URL_LIKE.test(entry)) continue;
    const dir = expandHome(entry, home);
    if (path.isAbsolute(dir) && !roots.includes(dir)) roots.push(dir);
  }
  return roots;
}

function skillsIn(g: GuardedFs, roots: string[]): { name: string; dir: string; manifest: string }[] {
  const found: { name: string; dir: string; manifest: string }[] = [];
  for (const root of roots) {
    for (const name of g.readdir(root)) {
      const dir = path.join(root, name);
      const manifest = path.join(dir, 'SKILL.md');
      if (g.exists(manifest) && !found.some((s) => s.name === name)) found.push({ name, dir, manifest });
    }
  }
  return found;
}

function writeAtomic(target: string, content: string): void {
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp`;
  fs.writeFileSync(temporary, content, { mode: 0o600 });
  fs.renameSync(temporary, target);
}

/**
 * Imports what OpenCode keeps on this Mac: every session in opencode.db (~/.local/share/opencode,
 * or XDG_DATA_HOME) as a conversation with a JSONL export as its raw copy, and from
 * ~/.config/opencode (or XDG_CONFIG_HOME) the global AGENTS.md, the instruction files, the skills
 * and the MCP servers of opencode.json. The database is read through a copy, only its project and
 * session tables are ever queried, and the log, shell and snapshot folders are never opened.
 */
export function createOpenCodeImporter(): Importer {
  return {
    vendor: VENDOR,

    async detect(homes: VendorHomes): Promise<SourceInfo> {
      const dbPath = path.join(homes.opencodeData, DB_FILE);
      const counts = emptyCounts();
      if (!fs.existsSync(dbPath)) return { vendor: VENDOR, found: false, path: homes.opencodeData, counts };
      const gc = guardedFs(VENDOR, homes.opencodeConfig);
      const check = (target: string) => {
        if (!mayRead(VENDOR, homes.opencodeData, target)) throw new NeverReadError(target);
      };
      let folders: string[] = [];
      try {
        withSqliteCopy(dbPath, (db) => {
          counts.conversations = countSessions(db);
          folders = readProjects(db).map((p) => p.worktree);
        }, check);
      } catch {
        // A database that can't be opened is counted at import, as an error.
      }
      const config = readOpenCodeConfig(gc, homes.opencodeConfig);
      counts.instructions = (gc.exists(path.join(homes.opencodeConfig, 'AGENTS.md')) ? 1 : 0) + globalInstructionFiles(config.instructions, homes.home, folders, (file) => gc.exists(file)).length;
      counts.skills = skillsIn(gc, skillRoots(config, homes.opencodeConfig, homes.home)).length;
      counts.mcpServers = config.proposals.length;
      return { vendor: VENDOR, found: true, path: homes.opencodeData, counts };
    },

    async run(context: ImportContext) {
      const { store, homes } = context;
      const tally = new ImportTally(VENDOR, context);
      const dbPath = path.join(homes.opencodeData, DB_FILE);
      const gc = guardedFs(VENDOR, homes.opencodeConfig);
      const check = (target: string) => {
        if (!mayRead(VENDOR, homes.opencodeData, target)) throw new NeverReadError(target);
      };
      const config = readOpenCodeConfig(gc, homes.opencodeConfig);
      const servers = config.proposals.map((p) => p.name);
      let folders: string[] = [];

      tally.report('sessions');
      if (fs.existsSync(dbPath)) {
        let cancelled = false;
        try {
          cancelled = withSqliteCopy(dbPath, (db) => {
            const projects = new Map(readProjects(db).map((p) => [p.id, p]));
            folders = [...projects.values()].map((p) => p.worktree);
            return importSessions(db, projects, servers);
          }, check);
        } catch (error) {
          tally.error(dbPath, error);
        }
        if (cancelled) return tally.summary(true);
      }

      /** Every session in time order, the sub-sessions under their root session's folder. Gives back true when cancelled. */
      function importSessions(db: DatabaseSync, projects: Map<string, { worktree: string }>, serverNames: string[]): boolean {
        const sessions = readSessions(db);
        const byId = new Map(sessions.map((s) => [s.id, s]));
        tally.total = sessions.length;
        tally.report('sessions');
        const rootOf = (session: SessionRow): SessionRow => {
          let current = session;
          const seen = new Set<string>();
          while (current.parent_id && byId.has(current.parent_id) && !seen.has(current.id)) {
            seen.add(current.id);
            current = byId.get(current.parent_id)!;
          }
          return current;
        };
        for (const session of sessions) {
          if (context.cancelled()) return true;
          const key = `${dbPath}#${session.id}`;
          try {
            const rows = readSessionRows(db, session);
            const jsonl = exportSession(rows);
            const size = Buffer.byteLength(jsonl);
            if (store.index.hasFile(VENDOR, key, size, session.time_updated)) {
              tally.skipped++;
              continue;
            }
            const root = rootOf(session);
            const record = store.workspace(root.directory || projects.get(root.project_id)?.worktree || null);
            const rawPath = store.rawPath(record, VENDOR, `${session.id}.jsonl`);
            writeAtomic(rawPath, jsonl);
            const parent = session.parent_id ? byId.get(session.parent_id) : undefined;
            const id = `${VENDOR}:${session.id}`;
            const conversation = convertSession(rows, { id, folderId: record.id, rawPath, parentTitle: parent ? parent.title?.trim() || 'Untitled conversation' : null, servers: serverNames });
            store.index.upsertConversation(conversation, context.now().toISOString());
            store.index.recordFile({ vendor: VENDOR, sourcePath: key, size, mtimeMs: session.time_updated, sha256: crypto.createHash('sha256').update(jsonl).digest('hex'), copiedTo: rawPath, conversationId: id, kind: 'conversations' });
            tally.counts.conversations++;
            tally.bytes += size;
          } catch (error) {
            tally.error(key, error);
          } finally {
            tally.done++;
            tally.report('sessions');
          }
        }
        return false;
      }

      tally.report('instructions');
      const agentsMd = path.join(homes.opencodeConfig, 'AGENTS.md');
      const instructionFiles = [
        ...(gc.exists(agentsMd) ? [{ file: agentsMd, name: 'AGENTS.md', description: "OpenCode's global instructions" }] : []),
        ...globalInstructionFiles(config.instructions, homes.home, [...folders, ...store.workspaces().map((w) => w.path).filter((p): p is string => !!p)], (file) => gc.exists(file),
          (entry, why) => context.log('instruction entry not copied', { vendor: VENDOR, entry, why }))
          .filter((file) => file !== agentsMd)
          .map((file) => ({ file, name: path.basename(file), description: `An instruction file from ${config.path ?? 'opencode.json'}` })),
      ];
      for (const { file, name, description } of instructionFiles) {
        if (context.cancelled()) return tally.summary(true);
        try {
          const stat = gc.stat(file);
          if (!stat) continue;
          if (store.index.hasFile(VENDOR, file, stat.size, stat.mtimeMs)) {
            tally.skipped++;
            continue;
          }
          const written = store.writeNote(store.notesDir(store.global, 'instructions'), gc.readFile(file), { vendor: VENDOR, path: file },
            { fileName: `${VENDOR}-${name}`, name, description, importedAt: context.now().toISOString() });
          store.index.recordFile({ vendor: VENDOR, sourcePath: file, size: stat.size, mtimeMs: stat.mtimeMs, sha256: null, copiedTo: written, conversationId: null, kind: 'instructions' });
          tally.counts.instructions++;
          tally.bytes += stat.size;
        } catch (error) {
          tally.error(file, error);
        }
      }

      tally.report('skills');
      for (const { name, dir, manifest } of skillsIn(gc, skillRoots(config, homes.opencodeConfig, homes.home))) {
        if (context.cancelled()) return tally.summary(true);
        try {
          const stat = gc.stat(manifest);
          if (!stat) continue;
          if (store.index.hasFile(VENDOR, manifest, stat.size, stat.mtimeMs)) {
            tally.skipped++;
            continue;
          }
          const destination = path.join(store.global.dir, 'skills', name);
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
      if (config.path) {
        try {
          const adopted = new Map(store.proposals(VENDOR).filter((p) => p.adoptedAs).map((p) => [p.id, p.adoptedAs!]));
          store.writeProposals(VENDOR, config.proposals.map((p) => (adopted.has(p.id) ? { ...p, adoptedAs: adopted.get(p.id) } : p)));
          tally.counts.mcpServers = config.proposals.length;
        } catch (error) {
          tally.error(config.path, error);
        }
      }

      tally.report('done');
      return tally.summary();
    },
  };
}
