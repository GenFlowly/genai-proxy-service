import fs from 'fs';
import os from 'os';
import path from 'path';
import { globBase, guardedWorkspace, holdsGuarded, judgePaths, linkTarget, MAX_LINKS, realTarget } from './pathPolicy';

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

  describe('a link whose destination is missing is judged where it leads, as a write through it creates that file', () => {
    const write = (file: string) => judgePaths({ toolName: 'Write', input: { file_path: file, content: 'x' } }, scope);
    const link = (name: string, to: string) => {
      fs.symlinkSync(to, path.join(folder, name));
      return path.join(folder, name);
    };

    it("refuses one to saved credentials, the app's data or the folder's protected files, and asks on this Mac for one elsewhere", () => {
      expect(write(link('dl-keys', path.join(home, '.ssh', 'authorized_keys')))).toMatchObject({ kind: 'refused', why: 'credentials' });
      expect(write(link('dl-approvals', path.join(scope.appDirs[0], 'mcp-server-approvals.json')))).toMatchObject({ kind: 'refused', why: 'app' });
      expect(write(link('dl-hook', '.git/hooks/pre-push'))).toMatchObject({ kind: 'refused', why: 'workspace' });
      const agent = path.join(home, 'Library', 'LaunchAgents', 'x.plist');
      expect(write(link('dl-agent', agent))).toEqual({ kind: 'outside', path: agent, access: 'write' });
      expect(fs.existsSync(path.join(folder, 'dl-keys'))).toBe(false);
    });

    it('a link to a missing file inside the folder is still inside', () => {
      expect(write(link('dl-notes', 'notes/new.md'))).toEqual({ kind: 'inside' });
      expect(linkTarget(path.join(folder, 'dl-notes'))).toBe(path.join(folder, 'notes', 'new.md'));
    });

    it('follows a chain of links, a relative one from its own folder, to the end', () => {
      fs.mkdirSync(path.join(folder, 'deep', 'er'), { recursive: true });
      link('chain-c', path.join(home, '.ssh', 'missing'));
      fs.symlinkSync('../../chain-c', path.join(folder, 'deep', 'er', 'chain-b'));
      link('chain-a', 'deep/er/chain-b');
      expect(linkTarget(path.join(folder, 'chain-a'))).toBe(path.join(home, '.ssh', 'missing'));
      expect(write(path.join(folder, 'chain-a'))).toMatchObject({ kind: 'refused', why: 'credentials' });
      link('up-dir', '..');
      expect(write(path.join(folder, 'up-dir', 'home', '.ssh', 'config'))).toMatchObject({ kind: 'refused', why: 'credentials' });
    });

    it('refuses a path whose links go round in a loop; a long chain within the limit is followed', () => {
      link('loop-a', 'loop-b');
      link('loop-b', 'loop-a');
      link('self', 'self');
      expect(linkTarget(path.join(folder, 'loop-a'))).toBeNull();
      expect(write(path.join(folder, 'loop-a'))).toMatchObject({ kind: 'refused', why: 'loop' });
      expect(judgePaths({ toolName: 'Read', input: { file_path: path.join(folder, 'self', 'x') } }, scope)).toMatchObject({ kind: 'refused', why: 'loop' });
      expect(realTarget(path.join(folder, 'self'))).toBe(path.join(folder, 'self'));
      for (let i = 0; i < MAX_LINKS; i++) link(`hop-${i}`, i === MAX_LINKS - 1 ? 'hop-end.txt' : `hop-${i + 1}`);
      expect(write(path.join(folder, 'hop-0'))).toEqual({ kind: 'inside' });
      link('hop-over', 'hop-0');
      expect(write(path.join(folder, 'hop-over'))).toMatchObject({ kind: 'refused', why: 'loop' });
    });
  });

  it("ignores case as macOS's file system does, by Unicode's full case folding, so ſ, the Kelvin sign or a ligature slips past nothing", () => {
    const write = (file: string) => judgePaths({ toolName: 'Write', input: { file_path: file, content: 'x' } }, scope);
    for (const file of ['.v\u017Fcode/tasks.json', '.hus\u212Ay/pre-commit', '.github/work\uFB02ows/ci.yml', 'pkg/.pre-commit-con\uFB01g.yaml']) {
      expect([file, write(path.join(folder, file))]).toEqual([file, expect.objectContaining({ kind: 'refused', why: 'workspace' })]);
    }
    fs.symlinkSync('.v\u017Fcode/tasks.json', path.join(folder, 'dl-tasks'));
    expect(write(path.join(folder, 'dl-tasks'))).toMatchObject({ kind: 'refused', why: 'workspace' });
    // Saved credentials and the app's data that don't exist yet, so nothing on disk gives their case.
    expect(write(path.join(home, '.aw\u017F', 'credentials'))).toMatchObject({ kind: 'refused', why: 'credentials' });
    expect(write(path.join(root, 'pro\uFB01le', 'coding-levels.json'))).toMatchObject({ kind: 'refused', why: 'app' });
    expect(write(path.join(home, 'Library', 'Application \u017Fupport', 'Unbiase Code', 'x.json'))).toMatchObject({ kind: 'refused', why: 'app' });
    expect(write(path.join(folder, 'src', '\u017Fcript.ts'))).toEqual({ kind: 'inside' });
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
