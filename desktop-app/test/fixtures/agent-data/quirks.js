#!/usr/bin/env node
/*
 * Makes the awkward cases an importer meets on a real Mac, laid out as a home folder, at test time
 * (UA-379): a transcript a writer is still on, a project folder that is a link, a transcript whose
 * folder is gone, a transcript of about 50 MB, and a SQLite database with an unflushed WAL. Nothing
 * here is committed; the output folder's `generated/` name is ignored by git.
 *
 *   node test/fixtures/agent-data/quirks.js [out dir]
 */
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { slugOf } = require('./scrub');

const BIG_BYTES = 50 * 1024 * 1024;
const SQLITE_ROWS = 500;
const UUIDS = {
  cut: '0000c0de-cafe-4000-8000-000000000001',
  link: '0000c0de-cafe-4000-8000-000000000002',
  gone: '0000c0de-cafe-4000-8000-000000000003',
  big: '0000c0de-cafe-4000-8000-000000000004',
};

const at = (minute) => new Date(Date.UTC(2026, 11, 21, 9, minute)).toISOString();

function record(cwd, type, content, minute) {
  return JSON.stringify({ type, uuid: `${type}-${minute}`, parentUuid: null, timestamp: at(minute), cwd, sessionId: 'quirk', version: '2.1.309', gitBranch: 'main', isSidechain: false, message: { role: type, content } });
}

/** A transcript's records as lines: a prompt, an answer, nothing more. */
function transcript(cwd, prompt, answer) {
  return [record(cwd, 'user', prompt, 0), record(cwd, 'assistant', [{ type: 'text', text: answer }], 1)];
}

function writeTranscript(home, cwd, uuid, lines, options = {}) {
  const dir = path.join(home, '.claude', 'projects', slugOf(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${uuid}.jsonl`);
  fs.writeFileSync(file, lines.join('\n') + (options.cut ? '\n' + options.cut : '\n'));
  return { dir, file, cwd, uuid };
}

/** Writes one user record over and over until the file is as big as asked, without holding it in memory. */
function writeBig(file, cwd, bytes) {
  const text = 'A long paragraph the person pasted, repeated. '.repeat(90);
  const line = record(cwd, 'user', text, 0) + '\n';
  const chunk = line.repeat(64);
  const fd = fs.openSync(file, 'w');
  let written = 0;
  try {
    while (written < bytes) {
      fs.writeSync(fd, chunk);
      written += chunk.length;
    }
  } finally {
    fs.closeSync(fd);
  }
  return written;
}

/**
 * A database in WAL mode whose rows sit in the -wal file: the files are copied while the
 * database is still open, before SQLite checkpoints them on close.
 */
function writeSqliteWithWal(dir) {
  const work = path.join(dir, 'work');
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(path.join(dir, 'sqlite'), { recursive: true });
  const source = path.join(work, 'quirk.sqlite');
  const db = new DatabaseSync(source);
  try {
    db.exec('pragma journal_mode = wal');
    db.exec('create table notes (id integer primary key, body text not null)');
    const insert = db.prepare('insert into notes (body) values (?)');
    for (let i = 0; i < SQLITE_ROWS; i++) insert.run(`note ${i}`);
    for (const suffix of ['', '-wal', '-shm']) {
      if (fs.existsSync(`${source}${suffix}`)) fs.copyFileSync(`${source}${suffix}`, path.join(dir, 'sqlite', `quirk.sqlite${suffix}`));
    }
  } finally {
    db.close();
  }
  fs.rmSync(work, { recursive: true, force: true });
  return { file: path.join(dir, 'sqlite', 'quirk.sqlite'), rows: SQLITE_ROWS };
}

/**
 * Lays the quirks in a folder used as a home. Gives where each one is, so a test can look for it.
 * The folders the transcripts point at live under `<dir>/code`, except the gone one.
 */
function makeQuirks(dir, options = {}) {
  const bigBytes = options.bigBytes ?? BIG_BYTES;
  const code = path.join(dir, 'code');
  for (const name of ['cut', 'target', 'big']) fs.mkdirSync(path.join(code, name), { recursive: true });

  const cut = writeTranscript(dir, path.join(code, 'cut'), UUIDS.cut, transcript(path.join(code, 'cut'), 'Is the file whole?', 'Not yet.'), {
    cut: '{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"still being writ',
  });

  const target = writeTranscript(dir, path.join(code, 'target'), UUIDS.link, transcript(path.join(code, 'target'), 'Which folder am I in?', 'The target.'));
  const linkedProject = path.join(dir, '.claude', 'projects', slugOf(path.join(code, 'link')));
  fs.symlinkSync(target.dir, linkedProject, 'dir');

  const gone = writeTranscript(dir, path.join(code, 'gone'), UUIDS.gone, transcript(path.join(code, 'gone'), 'Where did my folder go?', 'It was deleted.'));

  const bigDir = path.join(dir, '.claude', 'projects', slugOf(path.join(code, 'big')));
  fs.mkdirSync(bigDir, { recursive: true });
  const big = { file: path.join(bigDir, `${UUIDS.big}.jsonl`), cwd: path.join(code, 'big'), uuid: UUIDS.big };
  big.bytes = writeBig(big.file, big.cwd, bigBytes);

  return { home: dir, cut, link: { ...target, linkedProject, linkCwd: path.join(code, 'link') }, gone, big, sqlite: writeSqliteWithWal(dir) };
}

module.exports = { makeQuirks, UUIDS };

if (require.main === module) {
  const out = process.argv[2] ?? path.join(__dirname, 'quirks', 'generated');
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  const quirks = makeQuirks(out);
  console.log(`cut: ${quirks.cut.file}\nlink: ${quirks.link.linkedProject} -> ${quirks.link.dir}\ngone: ${quirks.gone.file}\nbig: ${quirks.big.file} (${quirks.big.bytes} bytes)\nsqlite: ${quirks.sqlite.file}`);
}
