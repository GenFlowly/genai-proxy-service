import fs from 'fs';

/**
 * A SQLite database and its WAL files are the person's alone (design: file mode 0600). Whichever
 * holder opens the file first sets the mode; the WAL files take the database's when SQLite makes
 * them, and are restricted again here in case they were already there.
 */
export function restrictSqliteFileModes(file: string): void {
  if (file === ':memory:') return;
  for (const suffix of ['', '-wal', '-shm']) {
    try {
      fs.chmodSync(`${file}${suffix}`, 0o600);
    } catch {
      // A WAL file that doesn't exist yet takes the database's mode when SQLite makes it.
    }
  }
}
