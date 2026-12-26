import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  APP_PROFILES, appProfilesPrefix, COMMAND_DOMAINS, commandCacheEnv, CREDENTIAL_PATHS, credentialPaths, foldCase, parseCommandDomains, PERSONAL_PATHS, personalPaths, PROTECTED_WORKSPACE_DIRS, PROTECTED_WORKSPACE_FILES,
  globAnyCase, globEscape, isProtectedWorkspacePath, MAX_SPELLINGS, protectedWorkspacePaths, workspaceInPersonalFolder,
} from './commandRules';

describe('the command rules', () => {
  it("names the person's own folders, which no command may read", () => {
    expect(PERSONAL_PATHS).toEqual(expect.arrayContaining(['Documents', 'Desktop', 'Downloads', 'Pictures', 'Movies', 'Music', 'Library/Mobile Documents']));
    expect(PERSONAL_PATHS).toEqual(expect.arrayContaining(['Library/Mail', 'Library/Messages', 'Library/Safari', 'Library/Application Support/AddressBook', 'Library/Calendars', 'Library/Photos']));
  });

  it("names the saved credentials, the Keychain's files and the coding CLIs' sign-ins, which no command may read", () => {
    expect(CREDENTIAL_PATHS).toEqual(expect.arrayContaining(['.ssh', '.aws', '.config/gh', '.gnupg', '.netrc', '.docker', '.kube']));
    // UA-234: the Keychain's files, npm's and git's saved tokens, and every coding CLI's sign-in.
    expect(CREDENTIAL_PATHS).toEqual(expect.arrayContaining(['Library/Keychains', '.npmrc', '.npmrcs', '.git-credentials']));
    expect(CREDENTIAL_PATHS).toEqual(expect.arrayContaining(['.claude', '.codex', '.local/share/opencode', '.local/state/opencode', '.config/opencode']));
  });

  it("names our app's own profiles by the start of their folders' name", () => {
    expect(APP_PROFILES).toBe('Library/Application Support/Unbiase Code');
    expect(appProfilesPrefix('/Users/someone')).toBe('/Users/someone/Library/Application Support/Unbiase Code');
  });

  it('keeps out of what git, node, npm, python and pip read: their settings and caches stay readable', () => {
    // Where they read from on a Mac (asked of each tool inside Codex's sandbox, UA-126). npm's
    // ~/.npmrc is denied (UA-234): commands get an empty one instead, and npm runs without it.
    const toolPaths = ['.gitconfig', '.config/git', '.npm', '.nvm', '.config/pip', '.pip', 'Library/Python', 'Library/Caches', 'Library/Application Support/pip', '.node_modules'];
    for (const tool of toolPaths) {
      for (const denied of [...PERSONAL_PATHS, ...CREDENTIAL_PATHS, APP_PROFILES]) expect(`${tool}/`.startsWith(denied)).toBe(false);
    }
    expect(commandCacheEnv('/Users/someone').NPM_CONFIG_USERCONFIG).toBe('/dev/null');
  });

  it('names each saved credential in this home folder, and where a link among them leads', () => {
    expect(credentialPaths('/Users/someone', {})).toEqual(CREDENTIAL_PATHS.map((name) => path.join('/Users/someone', name)));
    // A sign-in folder moved with the CLI's own variable, never the home folder or one around it.
    expect(credentialPaths('/Users/someone', { CODEX_HOME: '/Volumes/work/codex', CLAUDE_CONFIG_DIR: '/Users' })).toEqual([
      ...CREDENTIAL_PATHS.map((name) => path.join('/Users/someone', name)), '/Volumes/work/codex',
    ]);
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'rules-home-')));
    try {
      // The npmrc tool keeps ~/.npmrc as a link into ~/.npmrcs.
      fs.mkdirSync(path.join(home, '.npmrcs'));
      fs.writeFileSync(path.join(home, '.npmrcs', 'work'), '//registry.example.invalid/:_authToken=decoy\n');
      fs.symlinkSync(path.join(home, '.npmrcs', 'work'), path.join(home, '.npmrc'));
      const paths = credentialPaths(home, {});
      expect(paths).toEqual(expect.arrayContaining([path.join(home, '.npmrc'), path.join(home, '.npmrcs', 'work'), path.join(home, '.git-credentials')]));
      expect(paths.indexOf(path.join(home, '.npmrcs', 'work'))).toBe(paths.indexOf(path.join(home, '.npmrc')) + 1);
      expect(new Set(paths).size).toBe(paths.length);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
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

describe("a deployment's command domains (UA-689)", () => {
  it('reads a comma-separated list or an array of hosts, lowercased and without repeats', () => {
    expect(parseCommandDomains('registry.npmjs.org, *.PyPI.org,registry.npmjs.org')).toEqual(['registry.npmjs.org', '*.pypi.org']);
    expect(parseCommandDomains(['pypi.org', 'files.pythonhosted.org'])).toEqual(['pypi.org', 'files.pythonhosted.org']);
  });

  it('an empty list names no domain at all; none given keeps the default', () => {
    expect(parseCommandDomains('')).toEqual([]);
    expect(parseCommandDomains(' ')).toEqual([]);
    expect(parseCommandDomains([])).toEqual([]);
    expect(parseCommandDomains(undefined)).toBeNull();
    expect(parseCommandDomains(null)).toBeNull();
  });

  it('refuses a wildcard for everything, a port, a scheme, a path or a bare name', () => {
    for (const bad of ['*', '*,pypi.org', 'pypi.org:443', 'https://pypi.org', 'pypi.org/simple', 'localhost', 'pypi..org', '-pypi.org', 'a b.org']) {
      expect(parseCommandDomains(bad)).toBeNull();
    }
    expect(parseCommandDomains([1, 'pypi.org'])).toBeNull();
    expect(parseCommandDomains({ domains: 'pypi.org' })).toBeNull();
    // The default list is one the parser takes.
    expect(parseCommandDomains([...COMMAND_DOMAINS])).toEqual([...COMMAND_DOMAINS]);
  });

  it('protects the folders and files that run code outside a run, the same list for every coding agent', () => {
    expect(PROTECTED_WORKSPACE_DIRS).toEqual([
      '.git', '.claude', '.vscode', '.github/workflows', '.github/actions', '.husky', '.githooks', '.codex', '.cursor', '.opencode', '.idea', '.devcontainer', '.zed',
    ]);
    expect(PROTECTED_WORKSPACE_FILES).toEqual(expect.arrayContaining(['.mcp.json', '.envrc', '.npmrc', '.yarnrc', '.yarnrc.yml', '.pre-commit-config.yaml', 'opencode.json', 'mise.toml', '.mise.toml']));
    expect(protectedWorkspacePaths('/Users/a/site')).toEqual(expect.arrayContaining(['/Users/a/site/.git', '/Users/a/site/.github/workflows', '/Users/a/site/.npmrc']));
    for (const yes of ['.git', '.git/config', '.GIT/hooks/x', 'sub/.claude/settings.json', '.github/workflows/ci.yml', '.Husky/pre-commit', 'pkg/.npmrc', '.yarnrc.yml', './.envrc']) expect(isProtectedWorkspacePath(yes)).toBe(true);
    for (const yes of ['.github/actions/setup/action.yml', 'opencode.json', 'web/.opencode/plugin/x.ts', '.idea/workspace.xml', 'mise.toml', 'sub/.mise.toml', '.devcontainer/devcontainer.json', '.zed/settings.json']) expect(isProtectedWorkspacePath(yes)).toBe(true);
    for (const no of ['README.md', '.github/CODEOWNERS', '.gitignore', 'src/git.ts', 'notes/.envrc.md']) expect(isProtectedWorkspacePath(no)).toBe(false);
  });

  it('turns a literal path into a gitignore-style pattern: its glob characters escaped, or every letter in both cases', () => {
    expect(globEscape('/a/[b] (c)*?{d}!#e')).toBe('/a/\\[b\\] (c)\\*?{d}!#e');
    expect(globAnyCase('.Git/[x]')).toEqual(['.[gG][iI][tT]/\\[[xX]\\]']);
  });

  it("compares names as macOS's file system does, by Unicode's full case folding: ſ is an s, the Kelvin sign a k, ß ss, a ligature its letters", () => {
    expect(foldCase('.V\u017FCode')).toBe('.vscode');
    expect(foldCase('.hus\u212Ay')).toBe('.husky');
    expect(foldCase('.github/work\uFB02ows')).toBe('.github/workflows');
    expect(foldCase('.pre-commit-con\uFB01g.yaml')).toBe('.pre-commit-config.yaml');
    expect(foldCase('.\u1E9Eh')).toBe('.ssh');
    // What APFS keeps apart stays apart: the dotless i and İ are no i.
    expect(foldCase('.g\u0131t')).not.toBe('.git');
    expect(foldCase('.g\u0130t')).not.toBe('.git');
    for (const yes of ['.v\u017Fcode/tasks.json', '.hus\u212Ay/pre-commit', 'web/.github/work\uFB02ows/ci.yml', '.pre-commit-con\uFB01g.yaml', 'pkg/.mcp.j\u017Fon', 'mi\u017Fe.toml', '.githoo\u212A\u017F/x']) {
      expect([yes, isProtectedWorkspacePath(yes)]).toEqual([yes, true]);
    }
    expect(isProtectedWorkspacePath('src/\u017Fcript.ts')).toBe(false);
  });

  it('spells a literal path every way macOS takes it, as patterns: a class for each letter, and each character that stands for two or three letters', () => {
    expect(globAnyCase('.vscode')).toEqual(['.[vV][sS\u017F][cC][oO][dD][eE]']);
    expect(globAnyCase('.husky')).toEqual(['.[hH][uU][sS\u017F][kK\u212A][yY]']);
    expect(globAnyCase('.github/workflows')).toEqual([
      '.[gG][iI][tT][hH][uU][bB]/[wW][oO][rR][kK\u212A][fF][lL][oO][wW][sS\u017F]',
      '.[gG][iI][tT][hH][uU][bB]/[wW][oO][rR][kK\u212A][\uFB02][oO][wW][sS\u017F]',
    ]);
    expect(globAnyCase('.ssh')).toEqual(['.[sS\u017F][sS\u017F][hH]', '.[\u00DF\u1E9E][hH]']);
    expect(globAnyCase('Stra\u00DFe')).toEqual(['[sS\u017F][tT][rR][aA][sS\u017F][sS\u017F][eE]', '[sS\u017F][tT][rR][aA][\u00DF\u1E9E][eE]', '[\uFB05\uFB06][rR][aA][sS\u017F][sS\u017F][eE]', '[\uFB05\uFB06][rR][aA][\u00DF\u1E9E][eE]']);
    // More spellings than MAX_SPELLINGS: the strict one, and one loose pattern with any run of characters where a character can stand for letters.
    const many = globAnyCase('/Users/jessica/first-steps/stuff');
    expect(many).toEqual(['/[uU][sS\u017F][eE][rR][sS\u017F]/[jJ][eE][sS\u017F][sS\u017F][iI][cC][aA]/[fF][iI][rR][sS\u017F][tT]-[sS\u017F][tT][eE][pP][sS\u017F]/[sS\u017F][tT][uU][fF][fF]', '/[uU][sS\u017F][eE][rR][sS\u017F]/[jJ][eE]*[iI][cC][aA]/*[rR]*-*[eE][pP][sS\u017F]/*[uU]*']);
    expect(MAX_SPELLINGS).toBe(4);
  });

  it("matches a folder whose name holds the matcher's syntax (`?`, `*`, `[`, `]`, `\\`, braces, `!`, `#`), in node-ignore as Claude Code reads its rules (round 3)", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ignore = require('ignore') as (options?: object) => { add(pattern: string): { ignores(path: string): boolean } };
    for (const name of ['what?', 'a*b', '[draft]', 'back\\slash', 'x{1,2}', 'Q? (copy) #2 !', 'plain']) {
      const folder = `/Users/u/${name}`;
      const target = `${folder}/.git/config`.slice(1);
      for (const pattern of [globEscape(folder), ...globAnyCase(folder)]) {
        expect([name, ignore().add(`${pattern}/.git/**`.slice(1)).ignores(target)]).toEqual([name, true]);
        expect([name, ignore().add(`${pattern}/**`.slice(1)).ignores('Users/other/.git/config')]).toEqual([name, false]);
      }
    }
  });
});
