#!/usr/bin/env node
/*
 * Records a small, scrubbed sample of what a coding tool keeps on this Mac, laid out as a home
 * folder, so the importers have real files to run against (UA-379). Only what the importer reads is
 * copied, through scrub.js; sign-ins, settings and caches are never opened.
 *
 *   node test/fixtures/agent-data/record.js claude-code <out dir> [--transcripts <n>] [--project <slug>] [--max-kb <kb>]
 *
 * Claude Code: up to N transcripts from one project (the ones that used tools first, then the
 * smallest), each under the size cap once the api-request records are out, with their `<uuid>/`
 * folders; that project's memory notes; the global CLAUDE.md; up to two skills; the first 20
 * lines of history.jsonl; and only the MCP servers from ~/.claude.json. Without --project, the
 * smallest project that has a memory folder and a transcript under the cap is taken.
 */
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { scrubText, scrubValue, scrubJsonl, scrubClaudeJson, isDroppedRecord } = require('./scrub');

const TRANSCRIPT = /^[0-9a-f-]{36}\.jsonl$/i;
const TEXT_FILE = /\.(jsonl|json|md|txt)$/i;
const HISTORY_LINES = 20;
const MAX_SKILLS = 2;
/** A non-text attachment (an image a tool gave back) larger than this is left out. */
const MAX_BINARY = 100 * 1024;
const FIXTURE_BUDGET = 1024 * 1024;

function parseArgs(argv) {
  const [vendor, out, ...rest] = argv;
  const options = { vendor, out, transcripts: 3, project: null, maxKb: 150 };
  for (let i = 0; i < rest.length; i += 2) {
    const value = rest[i + 1];
    if (rest[i] === '--transcripts') options.transcripts = Number(value);
    else if (rest[i] === '--project') options.project = value;
    else if (rest[i] === '--max-kb') options.maxKb = Number(value);
    else throw new Error(`Unknown option ${rest[i]}`);
  }
  return options;
}

function cliVersion(command) {
  try {
    return execFileSync(command, ['--version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().split(/\s+/)[0];
  } catch {
    return 'unknown';
  }
}

/** What a transcript amounts to once the dropped records are out, and whether it used tools. */
function measure(file) {
  let kept = 0;
  let toolUses = 0;
  let assistant = 0;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      kept += line.length + 1;
      continue;
    }
    if (isDroppedRecord(record)) continue;
    kept += line.length + 1;
    if (record.type === 'assistant') {
      assistant++;
      for (const block of record.message?.content ?? []) if (block?.type === 'tool_use') toolUses++;
    }
  }
  return { kept, toolUses, assistant };
}

function listDir(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

const isDir = (target) => {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
};

/** The transcripts of a project worth taking, ranked: tool users first, then the smallest. */
function eligibleTranscripts(projectDir, maxBytes) {
  return listDir(projectDir)
    .filter((name) => TRANSCRIPT.test(name))
    .map((name) => ({ name, file: path.join(projectDir, name), size: fs.statSync(path.join(projectDir, name)).size }))
    // Dropping the request records rarely takes a file below a quarter of its size, so bigger ones are not read.
    .filter((t) => t.size <= maxBytes * 4)
    .map((t) => ({ ...t, ...measure(t.file) }))
    .filter((t) => t.kept < maxBytes)
    .sort((a, b) => b.toolUses - a.toolUses || a.kept - b.kept);
}

function memoryNotes(projectDir) {
  return listDir(path.join(projectDir, 'memory')).filter((name) => /\.md$/i.test(name)).sort();
}

function pickProject(projectsDir, options) {
  const maxBytes = options.maxKb * 1024;
  if (options.project) {
    const dir = path.join(projectsDir, options.project);
    if (!isDir(dir)) throw new Error(`No project ${options.project} under ${projectsDir}`);
    return { slug: options.project, dir, transcripts: eligibleTranscripts(dir, maxBytes).slice(0, options.transcripts) };
  }
  let best = null;
  for (const slug of listDir(projectsDir)) {
    const dir = path.join(projectsDir, slug);
    if (!isDir(dir)) continue;
    const notes = memoryNotes(dir);
    if (!notes.length) continue;
    const transcripts = eligibleTranscripts(dir, maxBytes).slice(0, options.transcripts);
    if (!transcripts.length) continue;
    const bytes = transcripts.reduce((sum, t) => sum + t.kept, 0) + notes.reduce((sum, name) => sum + fs.statSync(path.join(dir, 'memory', name)).size, 0);
    if (!best || bytes < best.bytes) best = { slug, dir, transcripts, bytes };
  }
  if (!best) throw new Error(`No project under ${projectsDir} has a memory folder and a transcript under ${options.maxKb} KB`);
  return best;
}

class Recorder {
  constructor(out, home) {
    this.out = out;
    this.home = home;
    this.leftOut = [];
    this.dropped = {};
    this.bytes = 0;
    this.files = 0;
  }

  write(relative, text) {
    const target = path.join(this.out, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
    this.bytes += fs.statSync(target).size;
    this.files++;
  }

  /** Copies one file scrubbed: records and JSON through the scrubber by value, text as text, small binaries as they are. */
  copyFile(source, relative) {
    if (/\.jsonl$/i.test(source)) {
      const scrubbed = scrubJsonl(fs.readFileSync(source, 'utf8'), this.home);
      for (const [type, count] of Object.entries(scrubbed.dropped)) this.dropped[type] = (this.dropped[type] ?? 0) + count;
      this.write(relative, scrubbed.text);
      return true;
    }
    if (TEXT_FILE.test(source)) {
      const text = fs.readFileSync(source, 'utf8');
      let scrubbed;
      try {
        scrubbed = /\.json$/i.test(source) ? JSON.stringify(scrubValue(JSON.parse(text), this.home), null, 1) + '\n' : scrubText(text, this.home);
      } catch {
        scrubbed = scrubText(text, this.home);
      }
      this.write(relative, scrubbed);
      return true;
    }
    const size = fs.statSync(source).size;
    if (size > MAX_BINARY) {
      this.leftOut.push(`${scrubText(source, this.home)} (${size} bytes, binary)`);
      return false;
    }
    const target = path.join(this.out, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(source, target);
    this.bytes += size;
    this.files++;
    return true;
  }

  copyTree(sourceDir, relativeDir) {
    for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
      const source = path.join(sourceDir, entry.name);
      const relative = path.join(relativeDir, scrubText(entry.name, this.home));
      if (entry.isSymbolicLink()) this.leftOut.push(`${scrubText(source, this.home)} (symbolic link)`);
      else if (entry.isDirectory()) this.copyTree(source, relative);
      else this.copyFile(source, relative);
    }
  }
}

function recordClaudeCode(options) {
  const home = os.homedir();
  const claudeDir = process.env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
  const recorder = new Recorder(options.out, home);
  const version = cliVersion('claude');
  const picked = pickProject(path.join(claudeDir, 'projects'), options);
  const slug = scrubText(picked.slug, home);
  const expected = { conversations: 0, notes: 0, instructions: 0, skills: 0, mcpServers: 0 };

  for (const transcript of picked.transcripts) {
    recorder.copyFile(transcript.file, path.join('.claude', 'projects', slug, transcript.name));
    expected.conversations++;
    const attachments = path.join(picked.dir, transcript.name.replace(/\.jsonl$/i, ''));
    if (isDir(attachments)) recorder.copyTree(attachments, path.join('.claude', 'projects', slug, path.basename(attachments)));
  }
  for (const name of memoryNotes(picked.dir)) {
    recorder.copyFile(path.join(picked.dir, 'memory', name), path.join('.claude', 'projects', slug, 'memory', name));
    expected.notes++;
  }

  const claudeMd = path.join(claudeDir, 'CLAUDE.md');
  if (fs.existsSync(claudeMd)) {
    recorder.copyFile(claudeMd, path.join('.claude', 'CLAUDE.md'));
    expected.instructions = 1;
  } else recorder.leftOut.push('CLAUDE.md (none on this Mac)');

  const skillsDir = path.join(claudeDir, 'skills');
  const skills = listDir(skillsDir).filter((name) => name !== 'synced' && fs.existsSync(path.join(skillsDir, name, 'SKILL.md'))).sort().slice(0, MAX_SKILLS);
  for (const name of skills) {
    recorder.copyTree(path.join(skillsDir, name), path.join('.claude', 'skills', name));
    expected.skills++;
  }
  if (listDir(skillsDir).includes('synced')) recorder.leftOut.push('skills/synced (skills synced from claude.ai; the importer does not read them)');

  const history = path.join(claudeDir, 'history.jsonl');
  if (fs.existsSync(history)) {
    const lines = fs.readFileSync(history, 'utf8').split('\n').filter(Boolean).slice(0, HISTORY_LINES)
      .map((line) => {
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          return scrubText(line, home);
        }
        if (record.pastedContents && typeof record.pastedContents === 'object') record.pastedContents = {};
        return JSON.stringify(scrubValue(record, home));
      });
    recorder.write(path.join('.claude', 'history.jsonl'), lines.join('\n') + '\n');
    recorder.leftOut.push(`history.jsonl after line ${HISTORY_LINES}, and every pastedContents`);
  }

  const claudeJson = path.join(home, '.claude.json');
  if (fs.existsSync(claudeJson)) {
    const text = scrubClaudeJson(fs.readFileSync(claudeJson, 'utf8'), home);
    recorder.write('.claude.json', text);
    const parsed = JSON.parse(text);
    const names = new Set();
    const take = (servers) => {
      for (const [name, server] of Object.entries(servers ?? {})) if (server && (typeof server.command === 'string' || typeof server.url === 'string')) names.add(name);
    };
    take(parsed.mcpServers);
    for (const project of Object.values(parsed.projects ?? {})) take(project.mcpServers);
    expected.mcpServers = names.size;
    recorder.leftOut.push('.claude.json: everything but mcpServers and projects.*.mcpServers');
  }

  for (const [type, count] of Object.entries(recorder.dropped)) recorder.leftOut.push(`${count} ${type} record${count === 1 ? '' : 's'} (request bodies)`);
  recorder.leftOut.push('.credentials.json, settings*.json, paste-cache, file-history, shell-snapshots, session-env, plugins, cache, debug, backups, sessions, state, daemon (never read)');

  const manifest = {
    vendor: 'claude-code',
    version,
    recordedAt: new Date().toISOString(),
    from: {
      slug,
      transcripts: picked.transcripts.map((t) => ({ file: t.name, bytes: t.size, keptBytes: t.kept, toolUses: t.toolUses, assistantRecords: t.assistant })),
      memoryNotes: expected.notes,
      skills,
    },
    leftOut: recorder.leftOut,
    expected,
    note: `Recorded from a real ~/.claude with record.js; the home is ${scrubText(home, home)}, every e-mail is person@example.com and anything key-like is [redacted]. The transcripts are the ones that used tools first, then the smallest, each under ${options.maxKb} KB once the api-request records were dropped.`,
  };
  recorder.write('manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  return { manifest, bytes: recorder.bytes, files: recorder.files };
}

if (require.main === module) {
  const options = parseArgs(process.argv.slice(2));
  if (!options.vendor || !options.out) {
    console.error('usage: node test/fixtures/agent-data/record.js <vendor> <out dir> [--transcripts <n>] [--project <slug>] [--max-kb <kb>]');
    process.exit(2);
  }
  if (options.vendor !== 'claude-code') {
    console.error(`No recorder for ${options.vendor} here; the Codex and OpenCode fixtures have their own.`);
    process.exit(2);
  }
  const { manifest, bytes, files } = recordClaudeCode(options);
  console.log(`${files} files, ${(bytes / 1024).toFixed(0)} KB -> ${options.out}`);
  console.log(JSON.stringify(manifest.expected));
  if (bytes > FIXTURE_BUDGET) console.error(`Over the ${FIXTURE_BUDGET / 1024} KB budget: take fewer transcripts or a lower --max-kb.`);
}

module.exports = { recordClaudeCode, eligibleTranscripts, measure };
