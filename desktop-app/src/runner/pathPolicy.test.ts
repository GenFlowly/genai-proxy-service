import fs from 'fs';
import os from 'os';
import path from 'path';
import { globBase, guardedWorkspace, holdsGuarded, judgePaths, realTarget } from './pathPolicy';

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

  it("reads a glob pattern's fixed start as where it reads: an absolute pattern, or one that climbs out of the search folder (round 3)", () => {
    expect(globBase('**/*.ts')).toBe('.');
    expect(globBase('/Users/u/Documents/**/*')).toBe('/Users/u/Documents');
    expect(globBase('../../*')).toBe('../..');
    expect(globBase('src/index.ts')).toBe('src');
    const elsewhere = path.join(root, 'elsewhere');
    expect(judgePaths({ toolName: 'Glob', input: { pattern: `${elsewhere}/**/*` } }, scope)).toEqual({ kind: 'outside', path: elsewhere, access: 'read' });
    expect(judgePaths({ toolName: 'Glob', input: { pattern: '../elsewhere/*.md' } }, scope)).toEqual({ kind: 'outside', path: elsewhere, access: 'read' });
    expect(judgePaths({ toolName: 'Glob', input: { pattern: '../../**', path: 'src' } }, scope)).toMatchObject({ kind: 'refused' });
    expect(judgePaths({ toolName: 'Glob', input: { pattern: '~/.ssh/*' } }, scope)).toMatchObject({ kind: 'refused', why: 'credentials' });
    expect(judgePaths({ toolName: 'Glob', input: { pattern: 'src/**/*.ts' } }, scope)).toEqual({ kind: 'inside' });
  });

  it('reads a path the way Claude Code does, trimmed, so a padded absolute path is judged where it leads', () => {
    const elsewhere = path.join(root, 'elsewhere');
    expect(judgePaths({ toolName: 'Grep', input: { pattern: '.', path: ` ${elsewhere}`, output_mode: 'content' } }, scope)).toEqual({ kind: 'outside', path: elsewhere, access: 'read' });
    expect(judgePaths({ toolName: 'Read', input: { file_path: `\t${home}/.ssh/id_rsa ` } }, scope)).toMatchObject({ kind: 'refused', why: 'credentials' });
    expect(judgePaths({ toolName: 'Glob', input: { pattern: ` ${elsewhere}/**/*` } }, scope)).toEqual({ kind: 'outside', path: elsewhere, access: 'read' });
  });

  it("refuses a folder that holds the app's data or saved credentials, such as the home folder or Library, whatever reads it", () => {
    expect(judgePaths({ toolName: 'Grep', input: { pattern: 'BEGIN', path: home } }, scope)).toMatchObject({ kind: 'refused' });
    expect(judgePaths({ toolName: 'Glob', input: { pattern: `${home}/**/*` } }, scope)).toMatchObject({ kind: 'refused' });
    expect(judgePaths({ toolName: 'LS', input: { path: path.join(home, 'Library') } }, scope)).toMatchObject({ kind: 'refused', why: 'app' });
    expect(judgePaths({ toolName: 'Grep', input: { pattern: 'x', path: root } }, scope)).toMatchObject({ kind: 'refused' });
    expect(holdsGuarded(home, scope)).toBe('app');
    expect(holdsGuarded(path.join(home, '.ssh', '..'), scope)).not.toBeNull();
    expect(holdsGuarded(folder, scope)).toBeNull();
    expect(holdsGuarded(path.join(root, 'profile', '..'), scope)).toBe('app');
  });

  it("refuses a workspace that holds the app's data or saved credentials, or is inside them; a project folder is fine (round 3)", () => {
    const where = { home, appDirs: scope.appDirs };
    expect(guardedWorkspace(home, where)).toBe('app');
    expect(guardedWorkspace(path.join(home, 'Library'), where)).toBe('app');
    expect(guardedWorkspace(path.join(home, 'Library', 'Application Support', 'Unbiase Code', 'agent-data'), where)).toBe('app');
    expect(guardedWorkspace(path.join(scope.appDirs[0], 'learned'), where)).toBe('app');
    expect(guardedWorkspace(path.join(home, '.ssh', 'keys'), where)).toBe('credentials');
    expect(guardedWorkspace(folder, where)).toBeNull();
    expect(guardedWorkspace(path.join(home, 'Library', 'Application Support', 'Other App'), where)).toBeNull();
  });
});
