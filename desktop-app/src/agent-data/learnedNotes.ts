import fs from 'fs';
import path from 'path';
import { parseNote } from './frontmatter';

/** A note that opens with bare `name:` and `description:` lines wrote its frontmatter without the fences: add them. */
export function fenced(text: string): string {
  if (text.startsWith('---')) return text;
  const lines = text.split('\n');
  const head = lines.findIndex((line) => !/^(name|description):\s*\S/.test(line));
  if (head < 1 || !lines.slice(0, head).some((line) => line.startsWith('name:'))) return text;
  return ['---', ...lines.slice(0, head), '---', ...lines.slice(head)].join('\n');
}
import type { AgentDataStore } from './store';

/** The most a learned note may be. */
export const LEARNED_NOTE_MAX_BYTES = 4_096;
/** Claude Code's own index of its memory folder: no frontmatter, and allowed more room. */
const INDEX_NOTE = 'MEMORY.md';
const INDEX_MAX_BYTES = 16_384;
/** Strings that make a note look like it carries a key; such a note is kept aside. */
const SECRET_SHAPES = [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/, /\b(sk|ghp|gho|glsa|glpat|xox[abpr]|AKIA)[-_][A-Za-z0-9_-]{8,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/, /\b[a-f0-9]{40,}\b/i];

/** What the context pack tells the agent about keeping notes, at the levels where it may write. */
export function learnedNotesInstruction(dir: string): string {
  return `# Keeping notes for next time

You may keep durable learnings about this folder for later runs, by any coding agent, in the folder
${dir}
Write one markdown file per fact, named for it, starting with a frontmatter of two lines, \`name:\` and
\`description:\`, then the fact in a few sentences. Keep only what will still be true and useful next time:
how things are set up, what to run, what went wrong and why. Never a secret, a token or a copy of code.
Nothing else may be written outside the working folder.`;
}

export interface LearnedSnapshot {
  files: Map<string, { size: number; mtimeMs: number }>;
}

/** The notes folder as it is before a run, so what the run added or changed can be told apart. */
export function snapshotLearned(dir: string): LearnedSnapshot {
  const files = new Map<string, { size: number; mtimeMs: number }>();
  if (fs.existsSync(dir)) {
    for (const name of fs.readdirSync(dir)) {
      const file = path.join(dir, name);
      const stat = fs.lstatSync(file);
      if (stat.isFile()) files.set(name, { size: stat.size, mtimeMs: stat.mtimeMs });
    }
  }
  return { files };
}

export interface LearnedOutcome {
  kept: string[];
  quarantined: { name: string; reason: string }[];
}

/**
 * After a run: every file the run added or changed in the learned folder is checked. Markdown under
 * the size limit with a name and description, and nothing that looks like a key, is kept and marked
 * with the run it came from; anything else goes to `quarantine/`, where the page shows it.
 */
export function checkLearnedNotes(store: AgentDataStore, dir: string, before: LearnedSnapshot, jobId: string): LearnedOutcome {
  const outcome: LearnedOutcome = { kept: [], quarantined: [] };
  if (!fs.existsSync(dir)) return outcome;
  const quarantine = path.join(dir, 'quarantine');
  const aside = (name: string, reason: string) => {
    fs.mkdirSync(quarantine, { recursive: true });
    fs.renameSync(path.join(dir, name), path.join(quarantine, `${Date.now()}-${name}`));
    outcome.quarantined.push({ name, reason });
  };
  for (const name of fs.readdirSync(dir)) {
    const file = path.join(dir, name);
    const stat = fs.lstatSync(file);
    if (stat.isDirectory()) continue;
    const was = before.files.get(name);
    if (was && was.size === stat.size && was.mtimeMs === stat.mtimeMs) continue;
    if (stat.isSymbolicLink() || !stat.isFile()) {
      fs.rmSync(file, { force: true });
      outcome.quarantined.push({ name, reason: 'not a file' });
      continue;
    }
    if (!/\.md$/i.test(name)) {
      aside(name, 'not markdown');
      continue;
    }
    const index = name === INDEX_NOTE;
    if (stat.size > (index ? INDEX_MAX_BYTES : LEARNED_NOTE_MAX_BYTES)) {
      aside(name, 'too long');
      continue;
    }
    const text = fs.readFileSync(file, 'utf8');
    const { frontmatter, body } = parseNote(fenced(text));
    if (!index && !body.trim()) {
      aside(name, 'no text');
      continue;
    }
    if (SECRET_SHAPES.some((shape) => shape.test(text))) {
      aside(name, 'looks like it holds a key');
      continue;
    }
    // An agent that skipped the frontmatter still wrote a fact: the file name and first line stand in.
    const firstLine = body.split('\n').map((l) => l.replace(/^#+\s*/, '').trim()).find(Boolean) ?? '';
    if (!index) {
      store.writeNote(dir, text, { vendor: 'unbiase', path: `run ${jobId}` }, {
        fileName: name,
        name: frontmatter?.fields.name ?? name.replace(/\.md$/i, ''),
        description: frontmatter?.fields.description ?? firstLine.slice(0, 120),
      });
    }
    outcome.kept.push(name);
  }
  return outcome;
}

/** The line the run's record ends with about its notes, or null when it wrote none. */
export function describeLearned(outcome: LearnedOutcome): { text: string; kept: number; setAside: number } | null {
  if (!outcome.kept.length && !outcome.quarantined.length) return null;
  const kept = outcome.kept.length ? `${outcome.kept.length} learned ${outcome.kept.length === 1 ? 'note' : 'notes'} kept` : '';
  const aside = outcome.quarantined.length ? `${outcome.quarantined.length} set aside (${outcome.quarantined.map((q) => `${q.name}: ${q.reason}`).join('; ')})` : '';
  return { text: `Notes for next time: ${[kept, aside].filter(Boolean).join(', ')}.`, kept: outcome.kept.length, setAside: outcome.quarantined.length };
}
