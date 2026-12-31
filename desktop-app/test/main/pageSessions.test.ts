import fs from 'fs';
import os from 'os';
import path from 'path';
import { endPageSessions } from '../../src/main/pageSessions';

/** What the pages of the last run kept for their session doesn't outlive it (UA-841). */
describe("the last run's page sessions", () => {
  let profile: string;
  beforeEach(() => { profile = fs.mkdtempSync(path.join(os.tmpdir(), 'page-sessions-')); });
  afterEach(() => {
    fs.chmodSync(profile, 0o700);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const write = (name: string) => {
    fs.mkdirSync(path.dirname(path.join(profile, name)), { recursive: true });
    fs.writeFileSync(path.join(profile, name), 'x');
  };

  it('go with their folder, and nothing else in the profile does', () => {
    for (const name of ['Session Storage/000005.ldb', 'Local Storage/leveldb/000003.log', 'runner.json']) write(name);
    expect(endPageSessions(profile)).toBeNull();
    expect((fs.readdirSync(profile, { recursive: true }) as string[]).sort()).toEqual(['Local Storage', 'Local Storage/leveldb', 'Local Storage/leveldb/000003.log', 'runner.json']);
    expect(endPageSessions(profile)).toBeNull();
  });

  it('are left for the next start where they can\'t be deleted, with the reason for the log', () => {
    write('Session Storage/000005.ldb');
    fs.chmodSync(path.join(profile, 'Session Storage'), 0o500);
    const left = endPageSessions(profile);
    fs.chmodSync(path.join(profile, 'Session Storage'), 0o700);
    expect(left).toBe('EACCES');
    expect(endPageSessions(profile)).toBeNull();
  });
});
