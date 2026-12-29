import fs from 'fs';
import os from 'os';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { BUILD_IMPORT_DIR, BUILD_IMPORT_FILE, snapshotBuildStoreOnce } from '../../src/engine/buildImport';
import { BuildStore } from '../../src/store/buildStore';

describe('snapshotBuildStoreOnce', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'build-import-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('copies the whole store into the engine folder once, private', () => {
    const store = new BuildStore(path.join(dir, 'agent-data', 'index.sqlite'));
    const conversation = store.createConversation('local', { title: 'Kept' });
    const dataDir = path.join(dir, 'engine-data');
    const log = jest.fn();
    expect(snapshotBuildStoreOnce(store, dataDir, log)).toBe(true);
    const file = path.join(dataDir, BUILD_IMPORT_DIR, BUILD_IMPORT_FILE);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const copy = new DatabaseSync(file);
    expect(copy.prepare('select title from build_conversations where id = ?').get(conversation.id)).toEqual({ title: 'Kept' });
    copy.close();
    fs.rmSync(file);
    expect(snapshotBuildStoreOnce(store, dataDir, log)).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
    store.close();
  });

  it('a failed copy leaves no folder, so the next launch tries again', () => {
    const dataDir = path.join(dir, 'engine-data');
    const log = jest.fn();
    expect(snapshotBuildStoreOnce({ snapshotTo: () => { throw new Error('disk full'); } }, dataDir, log)).toBe(false);
    expect(fs.existsSync(path.join(dataDir, BUILD_IMPORT_DIR))).toBe(false);
    expect(log).toHaveBeenCalledWith('build store copy failed', { error: expect.stringMatching(/^Error at (?!.*disk full)/) });
  });
});
