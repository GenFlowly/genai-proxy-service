import { COMMAND_DOMAINS, CREDENTIAL_PATHS, PERSONAL_PATHS } from './commandRules';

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
});
