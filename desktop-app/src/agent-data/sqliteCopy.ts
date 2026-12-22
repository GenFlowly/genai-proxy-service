import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Reads a vendor's SQLite database without touching it: the file is copied with its -wal and -shm
 * into a temporary folder, the copy is opened, and the copy is deleted after. Writes go to the copy
 * only, so a WAL that needs checkpointing checkpoints there.
 */
export function withSqliteCopy<T>(file: string, fn: (db: DatabaseSync) => T, check: (target: string) => void = () => undefined): T {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'unbiase-sqlite-'));
  try {
    const copy = path.join(dir, path.basename(file));
    for (const suffix of ['', '-wal', '-shm']) {
      const source = `${file}${suffix}`;
      if (!fs.existsSync(source)) continue;
      check(source);
      fs.copyFileSync(source, `${copy}${suffix}`);
    }
    const db = new DatabaseSync(copy);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** The tables a database has. */
export function tableNames(db: DatabaseSync): string[] {
  return db.prepare("select name from sqlite_master where type = 'table'").all().map((row) => String(row.name));
}
