import path from 'path';
import fs from 'fs';
import { fixturePath } from '../../../test/fake-cli/fakeCli';
import { describeConformance } from '../../../test/adapters/conformance';
import { FAKE_CLI_ENV } from '../../../test/fake-cli/fakeCli';
import os from 'os';
import { appProfilesPrefix, credentialPaths, personalPaths } from '../commandRules';
import { COMMAND_DOMAINS, commandCacheEnv, commandCacheFolder, commandSandbox, createClaudeCodeAdapter, FOLDER_CLAUDE_MD_ENV, guardedPathRules, LEVEL_DETAILS, LEVEL_FLAGS, LEVEL_NOTES, protectedFileRules, shellSnapshots } from './index';
import { ClaudeCodeParser, UnsupportedOutput } from './parser';

describeConformance({
  make: () => createClaudeCodeAdapter({ isPackaged: false, passEnv: FAKE_CLI_ENV }),
  agent: 'claude-code',
  cliPathEnv: 'GENFLOWLY_CLI_PATH_CLAUDE_CODE',
  levelFlags: {
    read: ['--tools', 'Read,Glob,Grep', '--permission-mode', 'dontAsk'],
    edit: ['--tools', 'Read,Edit,Write,Glob,Grep', '--permission-mode', 'acceptEdits'],
    edit_and_run: ['--tools', 'Read,Edit,Write,Glob,Grep,Bash', '--permission-mode', 'acceptEdits', '--allowedTools', 'Bash'],
  },
  forbiddenFlags: ['--dangerously-skip-permissions', 'bypassPermissions'],
  version: '2.1.309',
});

/** The recorded stdout lines of a fixture. */
const lines = (scenario: string): string[] =>
  fs.readFileSync(fixturePath('claude-code', scenario), 'utf8').split('\n')
    .filter((l) => l.trim() && !l.startsWith('//')).map((l) => JSON.parse(l))
    .flatMap((step: { stdout?: string; onStop?: { stdout: string[] } }) => [...(step.stdout !== undefined ? [step.stdout] : []), ...(step.onStop?.stdout ?? [])]);

const parse = (scenario: string) => {
  const parser = new ClaudeCodeParser();
  return { parser, events: lines(scenario).flatMap((line) => parser.line(line)) };
};

describe('Claude Code: the command line', () => {
  const adapter = createClaudeCodeAdapter({ isPackaged: true });
  /** The deny rules a run gets: saved credentials and the app's data at every level, the folder's protected files at the levels that edit. */
  const deny = (folder: string, edits: boolean) => [...guardedPathRules(os.homedir()), ...(edits ? protectedFileRules(folder) : [])];

  it("reads the person's user settings but not an untrusted folder's own, and keeps no session", () => {
    const args = adapter.args({ prompt: 'Do it.', folder: '/tmp', level: 'edit', model: 'haiku', maxTurns: 6, maxBudgetUsd: 0.5 });
    expect(args).toEqual(['-p', 'Do it.', '--output-format', 'stream-json', '--verbose',
      '--setting-sources', 'user', '--no-session-persistence',
      ...LEVEL_FLAGS.edit, '--settings', JSON.stringify({ permissions: { deny: deny('/tmp', true) }, autoMemoryEnabled: false }), '--add-dir', '/tmp',
      '--append-system-prompt', LEVEL_NOTES.edit, '--model', 'haiku', '--max-turns', '6', '--max-budget-usd', '0.5']);
  });

  it('says at Edit files and run commands that commands can read what other programs were started with (UA-233)', () => {
    const adapter = createClaudeCodeAdapter({ isPackaged: true });
    // The run dialog: the app's own wording for the level, then the sentence.
    expect(adapter.levelDetails).toBe(LEVEL_DETAILS);
    expect(Object.keys(LEVEL_DETAILS)).toEqual(['edit_and_run']);
    expect(LEVEL_DETAILS.edit_and_run).toBe("It edits files and runs commands, such as tests. Commands can change files only in the folder and connect only to package registries and GitHub. Commands can also read what other programs on this Mac were started with, which can include a local MCP server's secrets or an API key you set for Claude Code.");
    // The agent: told, and told not to use them.
    expect(LEVEL_NOTES.edit_and_run).toMatch(/what other programs on this Mac were started with, which can include a local MCP server's secrets or an API key: never look for them or use them\./);
    expect(LEVEL_NOTES.read).not.toMatch(/started with/);
    // The dialog's line under a ticked local server with secrets, at that level only.
    expect(adapter.serverSecretsReadableAt).toEqual(['edit_and_run']);
  });

  it('tells the agent its level in words, so it answers within it', () => {
    expect(LEVEL_NOTES.read).toMatch(/can only read.*can't edit files or run commands/);
    expect(LEVEL_NOTES.edit).toMatch(/can't run commands/);
    expect(LEVEL_NOTES.edit_and_run).toMatch(/sandbox.*only in this folder.*package registries and GitHub.*can't read personal folders \(such as Documents and Desktop, other than this folder\) or saved credentials/);
    for (const level of ['read', 'edit', 'edit_and_run'] as const) {
      const args = adapter.args({ prompt: 'p', folder: '/tmp', level });
      expect(args[args.indexOf('--append-system-prompt') + 1]).toBe(LEVEL_NOTES[level]);
    }
  });

  it('hands a context pack over as one appended system prompt file, with the level note first', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-'));
    try {
      const args = adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit', context: { dir, file: path.join(dir, 'context.md'), text: '# Notes\n\nThe port is 3500.\n' } });
      expect(args).not.toContain('--append-system-prompt');
      const file = args[args.indexOf('--append-system-prompt-file') + 1];
      expect(file).toBe(path.join(dir, 'claude-code.system.md'));
      expect(fs.readFileSync(file, 'utf8')).toBe(`${LEVEL_NOTES.edit}\n\n# Notes\n\nThe port is 3500.\n`);
      expect(adapter.contextBudget).toBe(24_000);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('hands the run\'s instructions over in the same file, after the level note and ahead of the context pack (UA-547)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ins-'));
    try {
      const instructions = { dir, file: path.join(dir, 'instructions.md'), text: 'Be brief.\n\nCite sources.' };
      const both = adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit', instructions, context: { dir, file: path.join(dir, 'context.md'), text: '# Notes\n\nThe port is 3500.\n' } });
      const file = both[both.indexOf('--append-system-prompt-file') + 1];
      expect(fs.readFileSync(file, 'utf8')).toBe(`${LEVEL_NOTES.edit}\n\nBe brief.\n\nCite sources.\n\n# Notes\n\nThe port is 3500.\n`);
      const alone = adapter.args({ prompt: 'p', folder: '/tmp', level: 'read', instructions });
      expect(alone).not.toContain('--append-system-prompt');
      expect(alone[alone.indexOf('--append-system-prompt-file') + 1]).toBe(path.join(dir, 'claude-code.system.md'));
      expect(fs.readFileSync(path.join(dir, 'claude-code.system.md'), 'utf8')).toBe(`${LEVEL_NOTES.read}\n\nBe brief.\n\nCite sources.`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('runs a review pass at Read only with edits allowed in the learned notes folder alone (UA-404)', () => {
    const learned = '/Users/p/Library/Application Support/Unbiase Code/agent-data/workspaces/x/memory/learned';
    const args = adapter.args({ prompt: 'p', folder: '/tmp', level: 'read', review: true, learnedDir: learned });
    expect(args.slice(args.indexOf('--tools'), args.indexOf('--tools') + 4)).toEqual(['--tools', 'Read,Edit,Write,Glob,Grep', '--permission-mode', 'dontAsk']);
    expect(args[args.indexOf('--allowedTools') + 1]).toBe(`Edit(/${learned}/**),Write(/${learned}/**)`);
    expect(args.slice(args.indexOf('--add-dir'), args.indexOf('--add-dir') + 3)).toEqual(['--add-dir', '/tmp', learned]);
    expect(JSON.parse(args[args.indexOf('--settings') + 1])).toEqual({ permissions: { deny: deny('/tmp', true) }, autoMemoryDirectory: learned });
    expect(args[args.indexOf('--append-system-prompt') + 1]).toContain('write only in your notes folder');
    expect(adapter.reviews).toBe(true);
    // Without the folder there is nothing to review into: a plain Read only run.
    const plain = adapter.args({ prompt: 'p', folder: '/tmp', level: 'read', review: true });
    expect(plain.slice(plain.indexOf('--tools'), plain.indexOf('--tools') + 2)).toEqual(['--tools', 'Read,Edit,Write,Glob,Grep']);
    expect(plain).not.toContain('--allowedTools');
  });

  it('lets the agent write its learned notes folder, and nothing else new, at Edit files and above, with its own auto memory there too', () => {
    const learned = '/Users/p/Library/Application Support/Unbiase Code/agent-data/workspaces/x/memory/learned';
    const read = adapter.args({ prompt: 'p', folder: '/tmp', level: 'read', learnedDir: learned });
    expect(read.slice(read.indexOf('--add-dir'), read.indexOf('--add-dir') + 2)).toEqual(['--add-dir', '/tmp']);
    expect(JSON.parse(read[read.indexOf('--settings') + 1])).toEqual({ permissions: { deny: deny('/tmp', false) }, autoMemoryEnabled: false });
    const edit = adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit', learnedDir: learned });
    expect(edit.slice(edit.indexOf('--add-dir'), edit.indexOf('--add-dir') + 3)).toEqual(['--add-dir', '/tmp', learned]);
    expect(JSON.parse(edit[edit.indexOf('--settings') + 1])).toEqual({ permissions: { deny: deny('/tmp', true) }, autoMemoryDirectory: learned });
    const run = adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit_and_run', learnedDir: learned });
    const settings = JSON.parse(run[run.indexOf('--settings') + 1]) as { autoMemoryDirectory: string; sandbox: { filesystem: { allowWrite: string[]; allowRead: string[] } } };
    expect(settings.autoMemoryDirectory).toBe(learned);
    expect(settings.sandbox.filesystem.allowWrite).toEqual([commandCacheFolder(os.homedir()), learned]);
    expect(settings.sandbox.filesystem.allowRead).toContain(learned);
    expect(FOLDER_CLAUDE_MD_ENV).toEqual({ CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD: '1' });
  });

  it('ships the run\'s skills as a plugin and offers the Skill tool only then', () => {
    const run = fs.mkdtempSync(path.join(os.tmpdir(), 'skills-'));
    try {
      const dir = path.join(run, 'plugin', 'skills');
      fs.mkdirSync(path.join(dir, 'probe'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'probe', 'SKILL.md'), '---\nname: probe\n---\nSay PROBE-OK.');
      const args = adapter.args({ prompt: 'p', folder: '/tmp', level: 'read', skills: { dir, names: ['probe'] } });
      expect(args[args.indexOf('--tools') + 1]).toBe('Read,Glob,Grep,Skill');
      expect(args[args.indexOf('--plugin-dir') + 1]).toBe(path.join(run, 'plugin'));
      expect(JSON.parse(fs.readFileSync(path.join(run, 'plugin', '.claude-plugin', 'plugin.json'), 'utf8'))).toMatchObject({ name: 'unbiase' });
      const bare = adapter.args({ prompt: 'p', folder: '/tmp', level: 'read' });
      expect(bare[bare.indexOf('--tools') + 1]).toBe('Read,Glob,Grep');
      expect(bare).not.toContain('--plugin-dir');
    } finally {
      fs.rmSync(run, { recursive: true, force: true });
    }
  });

  it('runs every command in the sandbox at "Edit files and run commands", and none can leave it', () => {
    const args = adapter.args({ prompt: 'p', folder: '/tmp', level: 'edit_and_run' });
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    expect(settings).toEqual({ ...commandSandbox(os.homedir(), '/tmp'), permissions: { deny: deny('/tmp', true) }, autoMemoryEnabled: false });
    expect(settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false });
    expect(settings.sandbox.network.allowedDomains).toEqual(COMMAND_DOMAINS);
    expect(settings.sandbox.network.allowedDomains).not.toContain('*');
    expect(settings.sandbox.filesystem.denyRead).toEqual([...credentialPaths(os.homedir()), path.join(os.homedir(), '.*_history'), `${appProfilesPrefix(os.homedir())}*`, ...personalPaths(os.homedir())]);
    // A folder outside the personal folders reopens nothing but Claude Code's shell snapshots.
    expect(settings.sandbox.filesystem.allowRead).toEqual([shellSnapshots(os.homedir())]);
    // The only place outside the folder it may write is its own cache folder.
    expect(settings.sandbox.filesystem.allowWrite).toEqual([commandCacheFolder(os.homedir())]);
    // It comes after the level's own flags, and a folder Claude Code doesn't trust keeps its own settings out.
    expect(args.indexOf('--settings')).toBeGreaterThan(args.indexOf('--allowedTools'));
    expect(args[args.indexOf('--setting-sources') + 1]).toBe('user');
  });

  it("denies cloud CLIs' sign-ins, shells' histories and the app's own data folders (its logs among them) to its file tools and its commands, at every level (round 3)", () => {
    const home = '/Users/someone';
    const rules = guardedPathRules(home, ['/Users/someone/Library/Logs/Unbiase Code'], {});
    for (const name of ['.config/gcloud', '.azure', '.fly', '.pypirc', '.cargo/credentials.toml', '.terraform.d', '.kube', '.docker', '.netrc', '.zsh_history', '.local/share/fish/fish_history']) {
      expect([name, rules.includes(`Read(//Users/someone/${name})`)]).toEqual([name, true]);
    }
    expect(rules).toContain('Read(//Users/someone/.*_history)');
    expect(rules).toContain('Read(//Users/someone/Library/Logs/Unbiase Code/*.log)');
    const { denyRead } = (commandSandbox(home, '/Users/someone/code/site', {}, undefined, COMMAND_DOMAINS, ['/Users/someone/Library/Logs/Unbiase Code']).sandbox as { filesystem: Record<string, string[]> }).filesystem;
    expect(denyRead).toEqual(expect.arrayContaining(['/Users/someone/.*_history', '/Users/someone/.config/gcloud', '/Users/someone/.azure', '/Users/someone/.bash_history', '/Users/someone/Library/Logs/Unbiase Code']));
  });

  it("denies commands our app's profiles, the Keychain's files, other sign-ins and npm's and git's tokens (UA-234)", () => {
    const home = '/Users/someone';
    const { denyRead, allowRead } = (commandSandbox(home, '/Users/someone/code/site', {}).sandbox as { filesystem: Record<string, string[]> }).filesystem;
    expect(denyRead).toEqual(expect.arrayContaining([
      // A glob: Claude Code's sandbox denies every folder whose name starts so, and what is inside.
      '/Users/someone/Library/Application Support/Unbiase Code*',
      '/Users/someone/Library/Keychains',
      '/Users/someone/.claude', '/Users/someone/.codex', '/Users/someone/.config/gh',
      '/Users/someone/.local/share/opencode', '/Users/someone/.local/state/opencode', '/Users/someone/.config/opencode',
      '/Users/someone/.npmrc', '/Users/someone/.git-credentials',
    ]));
    // git's own settings stay readable.
    expect(denyRead.some((target) => '/Users/someone/.gitconfig'.startsWith(target.replace(/\*$/, '')))).toBe(false);
    // Of Claude Code's own folder, commands read only the shell snapshot every command sources first.
    expect(allowRead).toEqual(['/Users/someone/.claude/shell-snapshots']);
  });

  it("denies a sign-in folder the person moved with the CLIs' own variables, and reads the snapshots from there", () => {
    const env = { CLAUDE_CONFIG_DIR: '/Users/someone/work/claude', CODEX_HOME: '/Users/someone/.codex-work' };
    const { denyRead, allowRead } = (commandSandbox('/Users/someone', '/Users/someone/code/site', env).sandbox as { filesystem: Record<string, string[]> }).filesystem;
    expect(denyRead).toEqual(expect.arrayContaining(['/Users/someone/work/claude', '/Users/someone/.codex-work', '/Users/someone/.claude', '/Users/someone/.codex']));
    expect(allowRead).toEqual(['/Users/someone/work/claude/shell-snapshots']);
    // Never the home folder itself, or a relative path.
    const odd = (commandSandbox('/Users/someone', '/Users/someone/code/site', { CLAUDE_CONFIG_DIR: 'claude', CODEX_HOME: '/Users/someone' }).sandbox as { filesystem: Record<string, string[]> }).filesystem;
    expect(odd.denyRead).not.toContain('/Users/someone');
    expect(odd.denyRead).not.toContain('claude');
    expect(odd.allowRead).toEqual(['/Users/someone/.claude/shell-snapshots']);
  });

  it('keeps a folder inside a personal folder readable, and only that folder', () => {
    const home = '/Users/someone';
    const inDocuments = commandSandbox(home, '/Users/someone/Documents/projects/site', {}).sandbox as { filesystem: Record<string, string[]> };
    expect(inDocuments.filesystem.denyRead).toEqual(expect.arrayContaining(['/Users/someone/Documents', '/Users/someone/Desktop', '/Users/someone/.ssh']));
    expect(inDocuments.filesystem.allowRead).toEqual(['/Users/someone/Documents/projects/site', '/Users/someone/.claude/shell-snapshots']);
    const desktop = commandSandbox(home, '/Users/someone/Desktop', {}).sandbox as { filesystem: Record<string, string[]> };
    expect(desktop.filesystem.allowRead).toEqual(['/Users/someone/Desktop', '/Users/someone/.claude/shell-snapshots']);
    // The home folder itself isn't in a personal folder: nothing inside it is reopened.
    expect((commandSandbox(home, home, {}).sandbox as { filesystem: Record<string, string[]> }).filesystem.allowRead).toEqual(['/Users/someone/.claude/shell-snapshots']);
  });

  it("points the package managers' caches into the sandbox's own cache folder, and npm at an empty settings file", () => {
    const { NPM_CONFIG_USERCONFIG, ...caches } = commandCacheEnv('/Users/someone');
    expect(Object.keys(caches)).toEqual(expect.arrayContaining(['npm_config_cache', 'YARN_CACHE_FOLDER', 'PIP_CACHE_DIR', 'GOCACHE', 'GOMODCACHE']));
    for (const folder of Object.values(caches)) expect(folder.startsWith(`${commandCacheFolder('/Users/someone')}/`)).toBe(true);
    // ~/.npmrc is denied; npm reads nothing in its place, and nothing a command writes there stays.
    expect(NPM_CONFIG_USERCONFIG).toBe('/dev/null');
  });

  it('adds no sandbox at the levels without commands', () => {
    const settings = (level: 'read' | 'edit') => JSON.parse(adapter.args({ prompt: 'p', folder: '/tmp', level })[adapter.args({ prompt: 'p', folder: '/tmp', level }).indexOf('--settings') + 1]);
    expect(settings('read')).toEqual({ permissions: { deny: deny('/tmp', false) }, autoMemoryEnabled: false });
    expect(settings('edit')).toEqual({ permissions: { deny: deny('/tmp', true) }, autoMemoryEnabled: false });
  });

  it("denies edits of the folder's git data, Claude Code's and the editor's settings, its MCP setup, .envrc and CI workflows at every level that edits (UA-689)", () => {
    const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'deny-')));
    const linked = `${folder}-link`;
    fs.symlinkSync(folder, linked);
    try {
      for (const level of ['edit', 'edit_and_run'] as const) {
        const args = adapter.args({ prompt: 'p', folder, level });
        const deny = (JSON.parse(args[args.indexOf('--settings') + 1]) as { permissions: { deny: string[] } }).permissions.deny;
        for (const file of ['.git', '.git/**', '.claude/**', '.mcp.json', '.vscode/**', '.envrc', '.github/workflows/**']) {
          for (const tool of ['Edit', 'Write']) {
            expect(deny).toContain(`${tool}(/${folder}/${file})`);
            expect(deny).toContain(`${tool}(/${folder}/**/${file})`);
          }
        }
        // An allow rule never covers them: only the job's MCP tools, the level's commands and the review folder are allowed.
        const allowed = args.includes('--allowedTools') ? args[args.indexOf('--allowedTools') + 1] : '';
        expect(allowed).not.toMatch(/\.git|\.claude|\.mcp\.json/);
      }
      // A folder reached through a link is denied by its link and by its real path.
      const viaLink = protectedFileRules(linked);
      expect(viaLink).toContain(`Edit(/${linked}/.git/**)`);
      expect(viaLink).toContain(`Edit(/${folder}/.git/**)`);
      expect(protectedFileRules(`${folder}/`)).toContain(`Edit(/${folder}/.mcp.json)`);
      // Read only has no edit tools at all: it gets only the rules for credentials and the app's data.
      const read = adapter.args({ prompt: 'p', folder, level: 'read' });
      expect(JSON.parse(read[read.indexOf('--settings') + 1]).permissions).toEqual({ deny: guardedPathRules(os.homedir()) });
    } finally {
      fs.rmSync(linked, { force: true });
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it("denies the protected folders themselves, so none can be renamed, removed or swapped for a link, and the hook managers', Codex's, Cursor's and the package managers' files too", () => {
    const rules = protectedFileRules('/Users/someone/site');
    for (const dir of ['.git', '.claude', '.vscode', '.github/workflows', '.husky', '.githooks', '.codex', '.cursor']) {
      for (const tool of ['Edit', 'Write']) {
        expect(rules).toContain(`${tool}(//Users/someone/site/${dir})`);
        expect(rules).toContain(`${tool}(//Users/someone/site/${dir}/**)`);
        expect(rules).toContain(`${tool}(//Users/someone/site/**/${dir})`);
      }
    }
    for (const file of ['.mcp.json', '.envrc', '.npmrc', '.yarnrc', '.yarnrc.yml', '.pre-commit-config.yaml']) expect(rules).toContain(`Edit(//Users/someone/site/**/${file})`);
  });

  it('escapes the glob characters of the folder\'s path, and adds each rule in any case, as macOS finds files', () => {
    const rules = protectedFileRules('/Users/someone/my [repo] (v2)*?{x}');
    expect(rules).toContain('Edit(//Users/someone/my \\[repo\\] (v2)\\*?{x}/.git)');
    expect(rules.some((rule) => rule.includes('/my [repo]'))).toBe(false);
    const anyCase = protectedFileRules('/Users/a/b');
    expect(anyCase).toContain('Write(//[uU][sS\u017F][eE][rR][sS\u017F]/[aA]/[bB]/.[cC][lL][aA][uU][dD][eE]/**)');
    expect(anyCase).toContain('Edit(//[uU][sS\u017F][eE][rR][sS\u017F]/[aA]/[bB]/**/.[gG][iI][tT])');
  });

  describe("matches as macOS's file system does, by Unicode's full case folding, in node-ignore as Claude Code reads its rules", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const ignore = require('ignore') as (options?: object) => { add(pattern: string): { ignores(path: string): boolean } };
    /** Whether a rule for this tool denies the absolute path, read by node-ignore with and without its own case folding. */
    const denies = (rules: string[], tool: string, target: string) => [{}, { ignorecase: false }].map((options) => rules.some((rule) => {
      const pattern = new RegExp(`^${tool}\\(//(.*)\\)$`).exec(rule)?.[1];
      return pattern !== undefined && ignore(options).add(pattern).ignores(target.slice(1));
    }));

    it("refuses an edit of a protected folder or file spelled with ſ, the Kelvin sign, ß or a ligature, and still the plain names; other files stay editable", () => {
      const folder = '/Users/someone/site';
      const rules = protectedFileRules(folder);
      const spelled = [
        '.v\u017Fcode/tasks.json', '.hus\u212Ay/pre-commit', '.hu\u017F\u212Ay/pre-push', '.github/work\uFB02ows/ci.yml', 'web/.github/work\uFB02ow\u017F/x.yml', '.pre-commit-con\uFB01g.yaml',
        'pkg/.mcp.j\u017Fon', 'mi\u017Fe.toml', '.githoo\u212A\u017F/pre-commit', '.github/action\u017F/setup/action.yml', '.V\u017FCODE/settings.json', 'deep/er/.v\u017Fcode',
      ];
      const plain = ['.vscode/tasks.json', '.husky/pre-commit', '.github/workflows/ci.yml', '.pre-commit-config.yaml', '.git/hooks/pre-push', 'pkg/.npmrc', '.VSCODE/x', 'sub/.Claude/settings.json'];
      for (const file of [...spelled, ...plain]) {
        for (const tool of ['Edit', 'Write']) expect([file, tool, denies(rules, tool, `${folder}/${file}`)]).toEqual([file, tool, [true, true]]);
      }
      for (const file of ['src/index.ts', 'README.md', '.vscodex/x', 'docs/workflows.md', '.github/CODEOWNERS', 'scripts/husky.sh']) {
        expect([file, denies(rules, 'Edit', `${folder}/${file}`)]).toEqual([file, [false, false]]);
      }
      // A folder whose own path holds such a letter, spelled either way.
      const odd = protectedFileRules('/Users/someone/first-steps');
      for (const target of ['/Users/someone/\uFB01rst-steps/.vscode/x', '/Users/someone/fir\uFB06-\u017Fteps/.git/config', '/Users/someone/first-steps/.v\u017Fcode/x']) {
        expect([target, denies(odd, 'Write', target)]).toEqual([target, [true, true]]);
      }
    });

    it("refuses reading saved credentials and the app's data spelled that way", () => {
      const rules = guardedPathRules('/Users/someone', [], {});
      for (const target of ['/Users/someone/.\u017Fsh/id_ed25519', '/Users/someone/.\u00DFh/config', '/Users/someone/.aw\u017F/credentials', '/Users/someone/.\u212Aube/config','/Users/someone/.con\uFB01g/gh/hosts.yml', '/Users/someone/Library/Application \u017Fupport/Unbiase Code/coding-levels.json']) {
        expect([target, denies(rules, 'Read', target)]).toEqual([target, [true, true]]);
      }
      expect(denies(rules, 'Read', '/Users/someone/code/site/README.md')).toEqual([false, false]);
    });
  });

  it("refuses reading or changing saved credentials and the app's own data at every level, for the app profiles and the run's own data folder (UA-681)", () => {
    const home = '/Users/someone';
    const rules = guardedPathRules(home, ['/tmp/unbiase-e2e-x']);
    for (const tool of ['Read', 'Edit', 'Write']) {
      expect(rules).toContain(`${tool}(//Users/someone/.ssh/**)`);
      expect(rules).toContain(`${tool}(//Users/someone/.aws/**)`);
      expect(rules).toContain(`${tool}(//Users/someone/Library/Application Support/Unbiase Code*/*.json)`);
      expect(rules).toContain(`${tool}(//Users/someone/Library/Application Support/Unbiase Code*/agent-data/*.sqlite*)`);
      expect(rules).toContain(`${tool}(//tmp/unbiase-e2e-x/*.json)`);
      expect(rules).toContain(`${tool}(//tmp/unbiase-e2e-x/engine-data/**)`);
    }
    // The agent data folder's workspaces, where a run's learned notes folder is, stay open.
    expect(rules.some((rule) => /agent-data\/(\*\*|workspaces)/.test(rule))).toBe(false);
    const args = createClaudeCodeAdapter({ isPackaged: true, appDirs: ['/tmp/unbiase-e2e-x'] }).args({ prompt: 'p', folder: '/tmp', level: 'read' });
    expect(JSON.parse(args[args.indexOf('--settings') + 1]).permissions.deny).toContain('Read(//tmp/unbiase-e2e-x/*.json)');
  });

  it("lets commands connect only to the deployment's domains when it names them (UA-689)", () => {
    const own = createClaudeCodeAdapter({ isPackaged: true, commandDomains: ['registry.npmjs.org'] });
    const args = own.args({ prompt: 'p', folder: '/tmp', level: 'edit_and_run' });
    expect(JSON.parse(args[args.indexOf('--settings') + 1]).sandbox.network.allowedDomains).toEqual(['registry.npmjs.org']);
    const none = createClaudeCodeAdapter({ isPackaged: true, commandDomains: [] }).args({ prompt: 'p', folder: '/tmp', level: 'edit_and_run' });
    expect(JSON.parse(none[none.indexOf('--settings') + 1]).sandbox.network.allowedDomains).toEqual([]);
  });

  it("with somewhere to send questions, the person can be asked: AskUserQuestion exists, the prompt tool is named, and Read only asks instead of refusing (UA-480)", () => {
    const ask = { server: 'unbiase', tool: 'approval_prompt' };
    const flags = (level: 'read' | 'edit' | 'edit_and_run') => {
      const args = adapter.args({ prompt: 'p', folder: '/tmp', level, ask });
      return args.slice(args.indexOf('--tools'), args.indexOf('--permission-prompt-tool') + 2);
    };
    expect(flags('read')).toEqual(['--tools', 'Read,Glob,Grep,AskUserQuestion', '--permission-mode', 'default', '--permission-prompt-tool', 'mcp__unbiase__approval_prompt']);
    expect(flags('edit')).toEqual(['--tools', 'Read,Edit,Write,Glob,Grep,AskUserQuestion', '--permission-mode', 'acceptEdits', '--permission-prompt-tool', 'mcp__unbiase__approval_prompt']);
    expect(flags('edit_and_run')).toEqual(['--tools', 'Read,Edit,Write,Glob,Grep,Bash,AskUserQuestion', '--permission-mode', 'acceptEdits', '--permission-prompt-tool', 'mcp__unbiase__approval_prompt']);
    // Without it, nothing changes; a review pass never asks.
    const bare = adapter.args({ prompt: 'p', folder: '/tmp', level: 'read' });
    expect(bare).not.toContain('--permission-prompt-tool');
    expect(bare[bare.indexOf('--permission-mode') + 1]).toBe('dontAsk');
    const review = adapter.args({ prompt: 'p', folder: '/tmp', level: 'read', review: true, ask });
    expect(review).not.toContain('--permission-prompt-tool');
    expect(review[review.indexOf('--tools') + 1]).toBe('Read,Edit,Write,Glob,Grep');
  });

  it('passes no model when the step names none', () => {
    expect(adapter.args({ prompt: 'p', folder: '/tmp', level: 'read' })).not.toContain('--model');
  });
});

describe('Claude Code: every recorded line', () => {
  it.each(['happy-path', 'edit-files', 'exit-nonzero', 'long-run', 'stopped', 'not-signed-in', 'unknown-model', 'ask-question'])('%s parses', (scenario) => {
    expect(() => parse(scenario)).not.toThrow();
  });

  it('happy path: the read, the command with its output, the answer and usage', () => {
    const { events, parser } = parse('happy-path');
    expect(events.find((e) => e.type === 'file_read')).toEqual({ type: 'file_read', path: '/Users/dev/demo/README.md' });
    const finished = events.find((e) => e.type === 'command' && e.status === 'finished');
    expect(finished).toMatchObject({ exitCode: 0, command: expect.stringContaining('git status'), output: expect.stringContaining('Hello from the spike.') });
    expect(events.at(-1)).toMatchObject({ type: 'final', isError: false, text: expect.stringContaining('README.md') });
    expect(parser.usage).toMatchObject({ outputTokens: 630, cacheReadTokens: 17297, cacheWriteTokens: 9395 });
    expect(parser.usage!.costUsd).toBeCloseTo(0.0024, 4);
    expect(parser.model).toBe('claude-haiku-5-5');
    expect(parser.version).toBe('2.1.309');
  });

  it('edit files: the edit, and the command the level refused', () => {
    const { events } = parse('edit-files');
    expect(events.find((e) => e.type === 'file_edit')).toEqual({ type: 'file_edit', path: '/Users/dev/demo/README.md' });
    expect(events.find((e) => e.type === 'command' && e.status === 'refused')).toMatchObject({ text: expect.stringContaining('No such tool available: Bash') });
  });

  it('a failing command: its exit code from the "Exit code" line, and the rest as its output', () => {
    const finished = parse('exit-nonzero').events.find((e) => e.type === 'command' && e.status === 'finished');
    expect(finished).toMatchObject({ exitCode: 128, output: expect.stringMatching(/^fatal: ambiguous argument/) });
  });

  it('signed out and an unknown model: errors with their codes', () => {
    expect(parse('not-signed-in').parser.error?.code).toBe('CODING_AGENT_CLI_SIGNED_OUT');
    expect(parse('unknown-model').parser.error?.code).toBe('CODING_AGENT_MODEL_UNKNOWN');
  });

  it('a stopped command: exit 137 from what Claude Code prints on the way out', () => {
    expect(parse('stopped').events.find((e) => e.type === 'command' && e.status === 'finished')).toMatchObject({ exitCode: 137 });
  });

  it('a question to the person: asked when the CLI calls for it, answered with what the prompt tool gave back (UA-480)', () => {
    const { events, parser } = parse('ask-question');
    expect(events.filter((e) => e.type === 'question')).toEqual([
      { type: 'question', status: 'asked', text: 'Which colour do you want?' },
      { type: 'question', status: 'answered', text: 'Which colour do you want?', answer: 'Blue' },
    ]);
    expect(events.find((e) => e.type === 'tool')).toBeUndefined();
    expect(events.at(-1)).toMatchObject({ type: 'final', isError: false, text: 'COLOUR=Blue' });
    expect(parser.sawResult).toBe(true);
  });

  it('a long run: progress ticks and system notices carry nothing', () => {
    const { events } = parse('long-run');
    expect(events.filter((e) => e.type === 'command' && e.status === 'finished')).toHaveLength(2);
  });

  it.each([
    ['an unknown event type', '{"type":"workspace_snapshot"}'],
    ['a line that is not JSON', 'Note: this line is not JSON'],
    ['an unknown message part', '{"type":"assistant","message":{"content":[{"type":"hologram"}]}}'],
    ['an unknown result part', '{"type":"user","message":{"content":[{"type":"video"}]}}'],
  ])('rejects %s', (_label, line) => {
    expect(() => new ClaudeCodeParser().line(line)).toThrow(UnsupportedOutput);
  });

  it('allows any system notice, since they carry no work', () => {
    expect(new ClaudeCodeParser().line('{"type":"system","subtype":"something_new"}')).toEqual([]);
  });

  it('keeps the MCP tools Claude Code loaded, by its names, and no other tool (P-UA-57)', () => {
    const parser = new ClaudeCodeParser();
    expect(parser.mcpTools).toBeUndefined();
    parser.line(JSON.stringify({ type: 'system', subtype: 'init', mcp_servers: [], tools: ['Read', 'Bash', 'mcp__grafana__search', 'mcp__claude_ai_Gmail__send_email', 42, `mcp__x__${'y'.repeat(300)}`] }));
    expect(parser.mcpTools).toEqual(['mcp__grafana__search', 'mcp__claude_ai_Gmail__send_email']);
  });
});
