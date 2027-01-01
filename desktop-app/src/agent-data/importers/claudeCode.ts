import fs from 'fs';
import path from 'path';
import { forEachJsonl } from '../jsonl';
import { emptyCounts, McpProposal, SourceInfo } from '../model';
import { guardedFs } from '../neverRead';
import type { AgentHomes } from '../../agentHomes';
import type { WorkspaceRecord } from '../store';
import { ClaudeTranscript } from './claudeTranscript';
import { ImportContext, Importer, ImportTally } from './types';

const VENDOR = 'claude-code';
const TRANSCRIPT = /^[0-9a-f-]{36}\.jsonl$/i;
const NOTE = /\.md$/i;
/** How far into a transcript to look for the folder it ran in. */
const CWD_LINES = 200;

/** The MCP servers in ~/.claude.json: at the top level and under each project. Nothing else there is read. */
export function claudeJsonProposals(text: string, sourcePath: string): McpProposal[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== 'object') return [];
  const root = parsed as { mcpServers?: unknown; projects?: Record<string, { mcpServers?: unknown }> };
  const found = new Map<string, McpProposal>();
  const take = (servers: unknown) => {
    if (!servers || typeof servers !== 'object') return;
    for (const [name, raw] of Object.entries(servers as Record<string, unknown>)) {
      if (!raw || typeof raw !== 'object' || found.has(name)) continue;
      const server = raw as { command?: unknown; args?: unknown; env?: unknown; url?: unknown; headers?: unknown };
      const proposal: McpProposal = { id: `${VENDOR}:${name}`, vendor: VENDOR, name, sourcePath };
      if (typeof server.command === 'string') {
        proposal.command = server.command;
        proposal.args = Array.isArray(server.args) ? server.args.map(String) : [];
        if (server.env && typeof server.env === 'object') proposal.env = Object.fromEntries(Object.entries(server.env as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
      } else if (typeof server.url === 'string') {
        proposal.url = server.url;
        if (server.headers && typeof server.headers === 'object') proposal.headers = Object.fromEntries(Object.entries(server.headers as Record<string, unknown>).map(([k, v]) => [k, String(v)]));
      } else continue;
      found.set(name, proposal);
    }
  };
  take(root.mcpServers);
  for (const project of Object.values(root.projects ?? {})) take(project?.mcpServers);
  return [...found.values()];
}

/**
 * Imports what Claude Code keeps in ~/.claude (or CLAUDE_CONFIG_DIR): every transcript with its
 * folder of attachments, every memory note, the global CLAUDE.md, the skills, and the MCP servers
 * from ~/.claude.json. Sign-ins, settings and caches are never opened (neverRead.ts).
 */
export function createClaudeCodeImporter(): Importer {
  return {
    vendor: VENDOR,

    async detect(homes: AgentHomes): Promise<SourceInfo> {
      const home = homes.claudeCode;
      const counts = emptyCounts();
      const found = fs.existsSync(home) && fs.statSync(home).isDirectory();
      if (!found) return { vendor: VENDOR, found: false, path: home, counts };
      const g = guardedFs(VENDOR, home);
      const projects = path.join(home, 'projects');
      for (const slug of g.readdir(projects)) {
        const dir = path.join(projects, slug);
        if (!g.stat(dir)?.isDirectory()) continue;
        counts.conversations += g.readdir(dir).filter((name) => TRANSCRIPT.test(name)).length;
        counts.notes += g.readdir(path.join(dir, 'memory')).filter((name) => NOTE.test(name)).length;
      }
      if (g.exists(path.join(home, 'CLAUDE.md'))) counts.instructions = 1;
      counts.skills = g.readdir(path.join(home, 'skills')).filter((name) => g.exists(path.join(home, 'skills', name, 'SKILL.md'))).length;
      if (fs.existsSync(homes.claudeJson)) counts.mcpServers = claudeJsonProposals(fs.readFileSync(homes.claudeJson, 'utf8'), homes.claudeJson).length;
      return { vendor: VENDOR, found: true, path: home, counts };
    },

    async run(context: ImportContext) {
      const { store, homes } = context;
      const home = homes.claudeCode;
      const g = guardedFs(VENDOR, home);
      const tally = new ImportTally(VENDOR, context);
      const projects = path.join(home, 'projects');
      const slugs = g.readdir(projects).filter((slug) => g.stat(path.join(projects, slug))?.isDirectory());
      const work: { slug: string; file: string }[] = [];
      for (const slug of slugs) for (const name of g.readdir(path.join(projects, slug))) if (TRANSCRIPT.test(name)) work.push({ slug, file: path.join(projects, slug, name) });
      tally.total = work.length;
      tally.report('transcripts');

      const records = new Map<string, WorkspaceRecord>();
      const recordFor = async (slug: string, firstTranscript: string | null): Promise<WorkspaceRecord> => {
        const known = records.get(slug);
        if (known) return known;
        let folder: string | null = null;
        if (firstTranscript) {
          let lines = 0;
          await forEachJsonl(firstTranscript, (value) => {
            lines++;
            if (!folder && value && typeof value === 'object' && typeof (value as { cwd?: unknown }).cwd === 'string') folder = (value as { cwd: string }).cwd;
            if (lines >= CWD_LINES || folder) throw new StopReading();
          }).catch((error) => {
            if (!(error instanceof StopReading)) throw error;
          });
        }
        const record = store.workspace(folder);
        records.set(slug, record);
        return record;
      };

      for (const { slug, file } of work) {
        if (context.cancelled()) return tally.summary(true);
        try {
          const stat = g.stat(file);
          if (!stat) continue;
          if (store.index.hasFile(VENDOR, file, stat.size, stat.mtimeMs)) {
            tally.skipped++;
            await recordFor(slug, file);
            continue;
          }
          const record = await recordFor(slug, file);
          const uuid = path.basename(file, '.jsonl');
          const rawPath = store.rawPath(record, VENDOR, `${uuid}.jsonl`);
          const copied = await g.copyFile(file, rawPath);
          tally.bytes += copied.bytes;
          const attachments = path.join(projects, slug, uuid);
          if (g.stat(attachments)?.isDirectory()) store.copyTree(attachments, store.rawPath(record, VENDOR, uuid));
          const transcript = new ClaudeTranscript();
          const stats = await forEachJsonl(rawPath, (value) => transcript.record(value));
          if (stats.bad) context.log('transcript lines skipped', { vendor: VENDOR, path: file, bad: stats.bad });
          const id = `${VENDOR}:${uuid}`;
          store.index.upsertConversation(transcript.toRecord(id, uuid, record.id, rawPath), context.now().toISOString());
          store.index.recordFile({ vendor: VENDOR, sourcePath: file, size: stat.size, mtimeMs: stat.mtimeMs, sha256: copied.sha256, copiedTo: rawPath, conversationId: id, kind: 'conversations' });
          tally.counts.conversations++;
        } catch (error) {
          tally.error(file, error);
        } finally {
          tally.done++;
          tally.report('transcripts');
        }
      }

      tally.report('memory');
      for (const slug of slugs) {
        if (context.cancelled()) return tally.summary(true);
        const memory = path.join(projects, slug, 'memory');
        const notes = g.readdir(memory).filter((name) => NOTE.test(name));
        if (!notes.length) continue;
        const transcripts = g.readdir(path.join(projects, slug)).filter((name) => TRANSCRIPT.test(name));
        const record = await recordFor(slug, transcripts.length ? path.join(projects, slug, transcripts[0]) : null);
        for (const name of notes) {
          const file = path.join(memory, name);
          try {
            const stat = g.stat(file);
            if (!stat) continue;
            if (store.index.hasFile(VENDOR, file, stat.size, stat.mtimeMs)) {
              tally.skipped++;
              continue;
            }
            const written = store.writeNote(store.notesDir(record, 'memory'), g.readFile(file), { vendor: VENDOR, path: file }, { fileName: name, importedAt: context.now().toISOString() });
            store.index.recordFile({ vendor: VENDOR, sourcePath: file, size: stat.size, mtimeMs: stat.mtimeMs, sha256: null, copiedTo: written, conversationId: null, kind: 'notes' });
            tally.counts.notes++;
            tally.bytes += stat.size;
          } catch (error) {
            tally.error(file, error);
          }
        }
      }

      tally.report('instructions');
      const claudeMd = path.join(home, 'CLAUDE.md');
      const claudeMdStat = g.stat(claudeMd);
      if (claudeMdStat) {
        try {
          if (store.index.hasFile(VENDOR, claudeMd, claudeMdStat.size, claudeMdStat.mtimeMs)) tally.skipped++;
          else {
            const written = store.writeNote(store.notesDir(store.global, 'instructions'), g.readFile(claudeMd), { vendor: VENDOR, path: claudeMd },
              { fileName: 'claude-code-CLAUDE.md', name: 'CLAUDE.md', description: "Claude Code's global instructions", importedAt: context.now().toISOString() });
            store.index.recordFile({ vendor: VENDOR, sourcePath: claudeMd, size: claudeMdStat.size, mtimeMs: claudeMdStat.mtimeMs, sha256: null, copiedTo: written, conversationId: null, kind: 'instructions' });
            tally.counts.instructions++;
          }
        } catch (error) {
          tally.error(claudeMd, error);
        }
      }

      tally.report('skills');
      const skills = path.join(home, 'skills');
      for (const name of g.readdir(skills)) {
        if (context.cancelled()) return tally.summary(true);
        const dir = path.join(skills, name);
        const manifest = path.join(dir, 'SKILL.md');
        const stat = g.stat(manifest);
        if (!stat) continue;
        try {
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
      if (fs.existsSync(homes.claudeJson)) {
        try {
          const proposals = claudeJsonProposals(fs.readFileSync(homes.claudeJson, 'utf8'), homes.claudeJson);
          const adopted = new Map(store.proposals(VENDOR).filter((p) => p.adoptedAs).map((p) => [p.id, p.adoptedAs!]));
          store.writeProposals(VENDOR, proposals.map((p) => (adopted.has(p.id) ? { ...p, adoptedAs: adopted.get(p.id) } : p)));
          tally.counts.mcpServers = proposals.length;
        } catch (error) {
          tally.error(homes.claudeJson, error);
        }
      }

      const history = path.join(home, 'history.jsonl');
      const historyStat = g.stat(history);
      if (historyStat && !store.index.hasFile(VENDOR, history, historyStat.size, historyStat.mtimeMs)) {
        try {
          const copied = await g.copyFile(history, store.rawPath(store.global, VENDOR, 'history.jsonl'));
          store.index.recordFile({ vendor: VENDOR, sourcePath: history, size: historyStat.size, mtimeMs: historyStat.mtimeMs, sha256: copied.sha256, copiedTo: store.rawPath(store.global, VENDOR, 'history.jsonl'), conversationId: null, kind: 'raw' });
          tally.bytes += copied.bytes;
        } catch (error) {
          tally.error(history, error);
        }
      }

      tally.report('done');
      return tally.summary();
    },
  };
}

class StopReading extends Error {}
