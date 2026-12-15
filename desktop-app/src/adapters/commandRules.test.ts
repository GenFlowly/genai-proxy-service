import fs from 'fs';
import os from 'os';
import path from 'path';
import { COMMAND_DOMAINS, CREDENTIAL_PATHS, PERSONAL_PATHS, personalPaths, workspaceInPersonalFolder } from './commandRules';

describe('the command rules', () => {
  it("names the person's own folders, which no command may read", () => {
    expect(PERSONAL_PATHS).toEqual(expect.arrayContaining(['Documents', 'Desktop', 'Downloads', 'Pictures', 'Movies', 'Music', 'Library/Mobile Documents']));
    expect(PERSONAL_PATHS).toEqual(expect.arrayContaining(['Library/Mail', 'Library/Messages', 'Library/Safari', 'Library/Application Support/AddressBook', 'Library/Calendars', 'Library/Photos']));
  });

  it('keeps out of what git, node, npm, python and pip read: their settings and caches stay readable', () => {
    // Where they read from on a Mac (asked of each tool inside Codex's sandbox, UA-126).
    const toolPaths = ['.gitconfig', '.config/git', '.npmrc', '.npm', '.nvm', '.config/pip', '.pip', 'Library/Python', 'Library/Caches', 'Library/Application Support/pip', '.node_modules'];
    for (const tool of toolPaths) {
      for (const denied of [...PERSONAL_PATHS, ...CREDENTIAL_PATHS]) expect(`${tool}/`.startsWith(`${denied}/`)).toBe(false);
    }
  });

  it('are relative to the home folder, and allow no wildcard domain', () => {
    for (const name of [...PERSONAL_PATHS, ...CREDENTIAL_PATHS]) expect(name.startsWith('/') || name.startsWith('~')).toBe(false);
    expect(COMMAND_DOMAINS).not.toContain('*');
  });

  it('knows a workspace in a personal folder, by its path or the real path a link leads to', () => {
    const home = '/Users/someone';
    expect(personalPaths(home)).toContain('/Users/someone/Library/Mobile Documents');
    expect(workspaceInPersonalFolder('/Users/someone/Documents/site', home)).toEqual(['/Users/someone/Documents/site']);
    expect(workspaceInPersonalFolder('/Users/someone/Desktop', home)).toEqual(['/Users/someone/Desktop']);
    expect(workspaceInPersonalFolder('/Users/someone/code/site', home)).toEqual([]);
    expect(workspaceInPersonalFolder('/Users/someone/Documents-old/site', home)).toEqual([]);
    expect(workspaceInPersonalFolder(home, home)).toEqual([]);
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rules-')));
    try {
      fs.mkdirSync(path.join(root, 'Documents', 'site'), { recursive: true });
      fs.symlinkSync(path.join(root, 'Documents', 'site'), path.join(root, 'site-link'));
      expect(workspaceInPersonalFolder(path.join(root, 'site-link'), root)).toEqual([path.join(root, 'site-link'), path.join(root, 'Documents', 'site')]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
