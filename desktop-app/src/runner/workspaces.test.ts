import fs from 'fs';
import os from 'os';
import path from 'path';
import { folderExists, Workspaces } from './workspaces';

describe('Workspaces', () => {
  let dir: string;
  beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ws-'))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('remembers, lists, changes and forgets folders, across restarts', () => {
    const file = path.join(dir, 'workspaces.json');
    const changes = jest.fn();
    const first = new Workspaces(file);
    first.onChange(changes);
    first.set('website', '/Users/a/site');
    first.set('api', '/Users/a/api');
    const second = new Workspaces(file);
    expect(second.list()).toEqual([{ name: 'api', folder: '/Users/a/api' }, { name: 'website', folder: '/Users/a/site' }]);
    second.set('website', '/Users/a/site2');
    expect(second.folder('website')).toBe('/Users/a/site2');
    second.forget('api');
    expect(new Workspaces(file).list()).toEqual([{ name: 'website', folder: '/Users/a/site2' }]);
    expect(changes).toHaveBeenCalledTimes(2);
    const later = jest.fn();
    const off = second.onChange(later);
    off();
    second.set('docs', '/Users/a/docs');
    expect(later).not.toHaveBeenCalled();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it('starts empty when the file is missing or damaged', () => {
    const file = path.join(dir, 'workspaces.json');
    expect(new Workspaces(file).list()).toEqual([]);
    fs.writeFileSync(file, '{not json');
    expect(new Workspaces(file).folder('website')).toBeUndefined();
  });

  it("names a folder after its last part, unique here; a folder already kept keeps its name", () => {
    const workspaces = new Workspaces(path.join(dir, 'workspaces.json'));
    expect(workspaces.nameFor('/Users/a/site')).toBe('site');
    workspaces.set('site', '/Users/a/site');
    expect(workspaces.nameFor('/Users/a/site')).toBe('site');
    expect(workspaces.nameFor('/Users/b/site')).toBe('site 2');
    workspaces.set('site 2', '/Users/b/site');
    expect(workspaces.nameFor('/Users/c/site/')).toBe('site 3');
    expect(workspaces.nameFor('/')).toBe('folder');
  });

  it('knows when a folder is gone', () => {
    expect(folderExists(dir)).toBe(true);
    expect(folderExists(path.join(dir, 'gone'))).toBe(false);
  });
});
