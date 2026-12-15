import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileRunnerIdStore, getOrCreateRunnerId } from './runnerId';

describe('runner id', () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-id-'));
    file = path.join(dir, 'profile', 'runner.json');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('is created once and stays the same across launches', () => {
    const first = getOrCreateRunnerId(fileRunnerIdStore(file));
    const second = getOrCreateRunnerId(fileRunnerIdStore(file));
    expect(first).toMatch(/^[0-9a-f-]{36}$/);
    expect(second).toBe(first);
  });

  it('gets a fresh id when the stored file is damaged', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{broken');
    const id = getOrCreateRunnerId(fileRunnerIdStore(file), () => '11111111-2222-4333-8444-555555555555');
    expect(id).toBe('11111111-2222-4333-8444-555555555555');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ runnerId: id });
  });

  it('gets a fresh id when the stored value is not an id', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ runnerId: '../../etc' }));
    const id = getOrCreateRunnerId(fileRunnerIdStore(file), () => 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE');
    expect(id).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  });

  it('leaves no temporary file behind', () => {
    getOrCreateRunnerId(fileRunnerIdStore(file));
    expect(fs.readdirSync(path.dirname(file))).toEqual(['runner.json']);
  });
});
