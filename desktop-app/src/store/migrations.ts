import type { DatabaseSync } from 'node:sqlite';
import { BUILD_SCHEMA_VERSION, MIGRATIONS } from './schema';

/** The message code for a store written by a newer app; the apps translate it like every server message. */
export const BUILD_STORE_TOO_NEW = 'BUILD_STORE_TOO_NEW';

/** The store was written by a newer app than this one. */
export class BuildStoreTooNewError extends Error {
  readonly code = BUILD_STORE_TOO_NEW;

  constructor(readonly found: number, readonly supported: number) {
    super(`This Build store is version ${found}; this app reads up to version ${supported}. Update Unbiase Code.`);
    this.name = 'BuildStoreTooNewError';
  }
}

/**
 * The Build store's schema version. Its own table, not `pragma user_version`, so the history
 * index's migrations and this track never collide in the shared file. Zero means no Build tables yet.
 */
export function buildSchemaVersion(db: DatabaseSync): number {
  const table = db.prepare(`select name from sqlite_master where type = 'table' and name = 'build_schema_version'`).get();
  if (!table) return 0;
  const row = db.prepare('select version from build_schema_version').get();
  return row ? Number(row.version) : 0;
}

/**
 * Brings the Build tables to this app's version: every migration past the stored version, each in
 * its own transaction, the version row updated with it. A newer store is refused before anything
 * is touched (design rule 13).
 */
export function migrateBuildStore(db: DatabaseSync): { from: number; to: number } {
  const from = buildSchemaVersion(db);
  if (from > BUILD_SCHEMA_VERSION) throw new BuildStoreTooNewError(from, BUILD_SCHEMA_VERSION);
  db.exec('create table if not exists build_schema_version (version integer not null)');
  if (from === 0 && !db.prepare('select version from build_schema_version').get()) {
    db.prepare('insert into build_schema_version (version) values (0)').run();
  }
  for (const migration of MIGRATIONS) {
    if (migration.version <= from) continue;
    db.exec('begin');
    try {
      for (const statement of migration.statements) db.exec(statement);
      db.prepare('update build_schema_version set version = ?').run(migration.version);
      db.exec('commit');
    } catch (error) {
      db.exec('rollback');
      throw error;
    }
  }
  return { from, to: BUILD_SCHEMA_VERSION };
}
