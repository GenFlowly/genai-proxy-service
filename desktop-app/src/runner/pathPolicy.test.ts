import fs from 'fs';
import os from 'os';
import path from 'path';
import { judgePaths, realTarget } from './pathPolicy';

describe("the path policy for a coding agent's file requests (UA-681)", () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'paths-')));
  const folder = path.join(root, 'site');
  const home = path.join(root, 'home');
  fs.mkdirSync(folder, { recursive: true });
  fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
  const scope = { folder, extra: [], home, appDirs: [path.join(root, 'profile')] };
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('judges only the file tools; one that names no path works in the folder', () => {
    expect(judgePaths({ toolName: 'Bash', input: { command: 'cat ~/.ssh/id_rsa' } }, scope)).toBeNull();
    expect(judgePaths({ toolName: 'Glob', input: { pattern: '**/*.ts' } }, scope)).toEqual({ kind: 'inside' });
    expect(judgePaths({ toolName: 'Read', input: { file_path: 'src/a.ts' } }, scope)).toEqual({ kind: 'inside' });
  });

  it('reads a path by where it leads: ~ is the home folder, .. and links are followed', () => {
    expect(judgePaths({ toolName: 'Read', input: { file_path: '~/.ssh/config' } }, scope)).toMatchObject({ kind: 'refused', why: 'credentials' });
    expect(judgePaths({ toolName: 'Read', input: { file_path: '../profile/x.json' } }, scope)).toMatchObject({ kind: 'refused', why: 'app' });
    fs.symlinkSync(root, path.join(folder, 'up'));
    expect(judgePaths({ toolName: 'Read', input: { file_path: 'up/elsewhere.txt' } }, scope)).toEqual({ kind: 'outside', path: path.join(root, 'elsewhere.txt'), access: 'read' });
    expect(realTarget(path.join(folder, 'up', 'not', 'yet'))).toBe(path.join(root, 'not', 'yet'));
  });
});
