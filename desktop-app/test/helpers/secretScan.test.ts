import fs from 'fs';
import os from 'os';
import path from 'path';
import { DECOY_KINDS, plant, scan } from './secretScan';

describe('the SecretScan helper (UA-463)', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'secret-scan-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('plants credential-shaped decoys, different every time, none of them a literal in the source', () => {
    const a = plant('dialog');
    const b = plant('dialog');
    expect(a.label).toBe('dialog');
    expect(a.token).toMatch(/^xoxb-\d{12}-\d{13}-[A-Za-z0-9]{24}$/);
    expect(a.key).toMatch(/^sk-[A-Za-z0-9]{48}$/);
    expect(a.password).toMatch(/^Pw-[A-Za-z0-9]{16}-\d{4}!$/);
    for (const kind of DECOY_KINDS) expect(a[kind]).not.toBe(b[kind]);
    expect(plant().label).toBe('planted');
  });

  it('catches a planted leak in a file, its SQLite WAL, or a capture, naming the place, the set and the kind', () => {
    const dialog = plant('dialog');
    const typed = plant('typed');
    const db = path.join(dir, 'index.sqlite');
    fs.writeFileSync(db, Buffer.concat([Buffer.from([0, 1, 2, 255]), Buffer.from(`row ${typed.password} end`), Buffer.from([0, 128])]));
    fs.writeFileSync(`${db}-wal`, `frame ${dialog.token}`);
    fs.writeFileSync(path.join(dir, 'runner.log'), `{"event":"x","note":"${dialog.key}"}\n`);
    const hits = scan([dialog, typed], {
      files: [db, path.join(dir, 'runner.log'), path.join(dir, 'missing.log')],
      captures: { 'sync push 1': JSON.stringify({ messages: [{ text: typed.password }] }), argv: `--prompt ${dialog.password}` },
    });
    expect(hits).toEqual([
      { where: db, decoy: 'typed', kind: 'password' },
      { where: `${db}-wal`, decoy: 'dialog', kind: 'token' },
      { where: path.join(dir, 'runner.log'), decoy: 'dialog', kind: 'key' },
      { where: 'sync push 1', decoy: 'typed', kind: 'password' },
      { where: 'argv', decoy: 'dialog', kind: 'password' },
    ]);
  });

  it('lets a decoy be where it is allowed, by set, place and kind, and nowhere else', () => {
    const dialog = plant('dialog');
    const typed = plant('typed');
    const db = path.join(dir, 'index.sqlite');
    fs.writeFileSync(db, `${typed.password} ${dialog.password}`);
    fs.writeFileSync(`${db}-wal`, typed.password);
    const allow = [{ decoy: 'typed', where: /index\.sqlite(-wal)?$/ }, { decoy: 'typed', where: 'sync push', kind: 'password' as const }];
    expect(scan([dialog, typed], { files: [db], captures: { 'sync push': `${typed.password} ${typed.token}` }, allow })).toEqual([
      { where: db, decoy: 'dialog', kind: 'password' },
      { where: 'sync push', decoy: 'typed', kind: 'token' },
    ]);
    expect(scan(typed, { files: [db], allow: [{ decoy: 'typed', where: 'index.sqlite' }, { decoy: 'typed', where: `${db}-wal` }] })).toEqual([]);
    expect(scan(typed, { files: [], captures: {} })).toEqual([]);
  });
});
