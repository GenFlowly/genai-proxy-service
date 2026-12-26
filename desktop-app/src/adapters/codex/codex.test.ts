import fs from 'fs';
import os from 'os';
import path from 'path';
import { describeConformance } from '../../../test/adapters/conformance';
import { FAKE_CLI_ENV, FAKE_CLI_PATH, fixturePath, runFakeCli, SCENARIOS } from '../../../test/fake-cli/fakeCli';
import { appProfilesPrefix, COMMAND_DOMAINS, commandCacheFolder, credentialPaths, personalPaths, PROTECTED_WORKSPACE_DIRS, PROTECTED_WORKSPACE_FILES, protectedWorkspacePaths } from '../commandRules';
import type { AgentEvent } from '../types';
import {
  ASK_TOOL_TIMEOUT_SEC, codexArgs, createCodexAdapter, DISABLED_FEATURES, globLiteral, LEVEL_DETAILS, LEVEL_FLAGS, LEVEL_NOTES, modelAndEffort, NESTED_POLICY, nestedProtected, noneOf, permissionProfile, PROFILE, READ_ONLY_ENV, toml,
} from './index';
import { CodexParser, errorCode, UnsupportedOutput, unwrapCommand } from './parser';

/** Codex's settings that turn its sandbox or approvals off, or trust what a repo brings: never ours. */
const FORBIDDEN = ['--dangerously-bypass-approvals-and-sandbox', '--yolo', 'danger-full-access', '--dangerously-bypass-hook-trust', '--trust', 'sandbox_mode', '--sandbox', '--full-auto', 'approval_policy="on-request"'];

/** An empty folder for the recorded flags: the profile names the protected entries a folder holds below its top. */
const FLAGS_FOLDER = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-flags-'));
afterAll(() => fs.rmSync(FLAGS_FOLDER, { recursive: true, force: true }));

describeConformance({
  make: () => createCodexAdapter({ isPackaged: false, passEnv: FAKE_CLI_ENV }),
  agent: 'codex',
  cliPathEnv: 'GENFLOWLY_CLI_PATH_CODEX',
  levelFlags: LEVEL_FLAGS_RECORDED(),
  flagsFolder: FLAGS_FOLDER,
  forbiddenFlags: FORBIDDEN,
  version: '0.177.4',
  signInArgs: 'login status',
  differences: {
    reportsFileReads: false,
    triesCommandAtEdit: false,
    failingCommand: { result: { status: 'finished', exitCode: 0 }, lastEvent: { type: 'final', isError: false } },
    stoppedCommandExit: null,
  },
});

/** The flags as the spike recorded them (UA-116), written out so a change to LEVEL_FLAGS shows here. */
function LEVEL_FLAGS_RECORDED() {
  return {
    read: ['-c', `permissions.${PROFILE}=${toml(permissionProfile('read', os.homedir(), FLAGS_FOLDER))}`],
    edit: ['-c', `permissions.${PROFILE}=${toml(permissionProfile('edit', os.homedir(), FLAGS_FOLDER))}`, '--disable', 'shell_tool', '--disable', 'unified_exec'],
    edit_and_run: ['-c', `permissions.${PROFILE}=${toml(permissionProfile('edit_and_run', os.homedir(), FLAGS_FOLDER))}`, '-c', 'features.network_proxy=true'],
  };
}

/** The recorded stdout lines of a fixture, with what it prints when stopped. */
const lines = (scenario: string): string[] =>
  fs.readFileSync(fixturePath('codex', scenario), 'utf8').split('\n')
    .filter((l) => l.trim() && !l.startsWith('//')).map((l) => JSON.parse(l))
    .flatMap((step: { stdout?: string; onStop?: { stdout: string[] } }) => [...(step.stdout !== undefined ? [step.stdout] : []), ...(step.onStop?.stdout ?? [])]);

const parse = (scenario: string, servers: ConstructorParameters<typeof CodexParser>[0] = []) => {
  const parser = new CodexParser(servers);
  return { parser, events: lines(scenario).flatMap((line) => parser.line(line)) };
};
const value = (args: string[], key: string) => args.find((a) => a.startsWith(`${key}=`))?.slice(key.length + 1);

describe('Codex: the command line', () => {
  const home = '/Users/someone';

  it("runs codex exec in JSON, with none of the person's own config, command rules or saved session", () => {
    const args = codexArgs({ prompt: 'Do it.', folder: '/tmp/repo', level: 'edit', model: 'gpt-5.6-sol low' }, home);
    expect(args.slice(0, 6)).toEqual(['exec', '--json', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--skip-git-repo-check']);
    expect(args.slice(-4)).toEqual(['-C', '/tmp/repo', '--', 'Do it.']);
    for (const feature of DISABLED_FEATURES) expect(args.join(' ')).toContain(`--disable ${feature}`);
    expect(value(args, 'approval_policy')).toBe('"never"');
    expect(value(args, 'web_search')).toBe('"disabled"');
    expect(value(args, 'agents.enabled')).toBe('false');
    expect(value(args, 'default_permissions')).toBe(`"${PROFILE}"`);
  });

  it('takes a reasoning effort written after the model, as Codex shows it', () => {
    expect(modelAndEffort('gpt-5.6-sol low')).toEqual({ model: 'gpt-5.6-sol', effort: 'low' });
    expect(modelAndEffort(' gpt-5.6-sol  HIGH ')).toEqual({ model: 'gpt-5.6-sol', effort: 'high' });
    expect(modelAndEffort('gpt-5.6-sol')).toEqual({ model: 'gpt-5.6-sol' });
    expect(modelAndEffort('low')).toEqual({ model: 'low' });
    expect(modelAndEffort(null)).toEqual({});
    const args = codexArgs({ prompt: 'p', folder: '/tmp', level: 'read', model: 'gpt-5.6-sol low' }, home);
    expect(args.slice(args.indexOf('-m'), args.indexOf('-m') + 2)).toEqual(['-m', 'gpt-5.6-sol']);
    expect(value(args, 'model_reasoning_effort')).toBe('"low"');
    const none = codexArgs({ prompt: 'p', folder: '/tmp', level: 'read' }, home);
    expect(none).not.toContain('-m');
    expect(value(none, 'model_reasoning_effort')).toBeUndefined();
  });

  it('tells the agent its level in words, so it answers within it', () => {
    for (const level of ['read', 'edit', 'edit_and_run'] as const) {
      expect(value(codexArgs({ prompt: 'p', folder: '/tmp', level }, home), 'developer_instructions')).toBe(JSON.stringify(LEVEL_NOTES[level]));
      const skillsRun = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-skills-'));
      fs.mkdirSync(path.join(skillsRun, 'probe'), { recursive: true });
      fs.writeFileSync(path.join(skillsRun, 'probe', 'SKILL.md'), '---\nname: probe\n---\nSay PROBE-OK.');
      const withSkills = value(codexArgs({ prompt: 'p', folder: '/tmp', level, skills: { dir: skillsRun, names: ['probe'] } }, home), 'developer_instructions')!;
      expect(JSON.parse(withSkills)).toBe(`${LEVEL_NOTES[level]}\n\n## Skills for this run\n\nEach skill below says when it applies and what to do. Use one when the task matches it.\n\n### probe\n---\nname: probe\n---\nSay PROBE-OK.`);
      fs.rmSync(skillsRun, { recursive: true, force: true });
      const learned = `${home}/Library/Application Support/Unbiase Code/agent-data/workspaces/x/memory/learned`;
      const profile = permissionProfile(level, home, '/tmp', learned) as { filesystem: Record<string, string> };
      expect(profile.filesystem[learned]).toBe(level === 'read' ? undefined : 'write');
      expect(value(codexArgs({ prompt: 'p', folder: '/tmp', level, context: { dir: '/run', file: '/run/context.md', text: '# Notes\n\nPort 3500.' } }, home), 'developer_instructions'))
        .toBe(JSON.stringify(`${LEVEL_NOTES[level]}\n\n# Notes\n\nPort 3500.`));
    }
    expect(LEVEL_NOTES.read).toMatch(/can't change any file, connect anywhere, or read anything in the home folder other than this folder.*personal folders, saved credentials/);
    expect(LEVEL_NOTES.edit).toMatch(/can't run commands/);
    expect(LEVEL_NOTES.edit_and_run).toMatch(/only in this folder.*package registries and GitHub.*personal folders.*saved credentials/);
  });

  it('gives the run\'s instructions as developer instructions after the level note and ahead of the context pack (UA-547)', () => {
    const instructions = { dir: '/run', file: '/run/instructions.md', text: 'Be brief.\n\nCite sources.' };
    for (const level of ['read', 'edit', 'edit_and_run'] as const) {
      expect(value(codexArgs({ prompt: 'p', folder: '/tmp', level, instructions }, home), 'developer_instructions')).toBe(JSON.stringify(`${LEVEL_NOTES[level]}\n\nBe brief.\n\nCite sources.`));
      expect(value(codexArgs({ prompt: 'p', folder: '/tmp', level, instructions, context: { dir: '/run', file: '/run/context.md', text: '# Notes\n\nPort 3500.' } }, home), 'developer_instructions'))
        .toBe(JSON.stringify(`${LEVEL_NOTES[level]}\n\nBe brief.\n\nCite sources.\n\n# Notes\n\nPort 3500.`));
    }
    const asking = codexArgs({ prompt: 'p', folder: '/tmp', level: 'edit', instructions, ask: { server: 'unbiase', tool: 'ask_user' } }, home);
    const text = JSON.parse(value(asking, 'developer_instructions')!) as string;
    expect(text.indexOf('Be brief.')).toBeGreaterThan(text.indexOf('ask_user'));
  });

  it('writes -c values as TOML: quoted strings, inline tables, arrays', () => {
    expect(toml({ a: 'x"y', b: [1, 'two'], c: { 'd.e': true } })).toBe('{"a"="x\\"y", "b"=[1, "two"], "c"={"d.e"=true}}');
  });
});

describe('Codex: asking the person (UA-490)', () => {
  const home = '/Users/dev';
  const start = { prompt: 'Do it.', folder: '/tmp/repo', level: 'read' as const };

  it('with our ask tool, the instructions tell the agent to ask through it; a review pass and a run without it say nothing', () => {
    const asked = value(codexArgs({ ...start, ask: { server: 'unbiase', tool: 'ask_user' } }, home), 'developer_instructions')!;
    expect(asked).toContain('call the unbiase ask_user tool and wait for its answer');
    expect(asked.indexOf(LEVEL_NOTES.read)).toBeLessThan(asked.indexOf('unbiase ask_user'));
    expect(value(codexArgs(start, home), 'developer_instructions')).not.toContain('ask_user');
    expect(value(codexArgs({ ...start, review: true, learnedDir: '/tmp/notes', ask: { server: 'unbiase', tool: 'ask_user' } }, home), 'developer_instructions')).not.toContain('ask_user');
  });

  it('our server gets a long tool timeout, so a question can wait for the person; the job servers keep the default', () => {
    const servers = [
      { name: 'unbiase', kind: 'app' as const, command: 'relay', args: ['s0.sock'] },
      { name: 'github', kind: 'connector' as const, command: 'relay', args: ['s1.sock'] },
    ];
    const override = value(codexArgs({ ...start, mcp: { dir: '/tmp/mcp', servers } }, home), 'mcp_servers')!;
    expect(override).toContain(`"unbiase"={"command"="relay", "args"=["s0.sock"], "default_tools_approval_mode"="approve", "tool_timeout_sec"=${ASK_TOOL_TIMEOUT_SEC}}`);
    expect(override).toContain('"github"={"command"="relay", "args"=["s1.sock"], "default_tools_approval_mode"="approve"}');
  });

  it("our server's recall calls (UA-477) are MCP call events on the unbiase server, as a local server's are", () => {
    const parser = new CodexParser([{ name: 'unbiase', kind: 'app', command: 'relay', args: ['s0.sock'] }]);
    parser.line(JSON.stringify({ type: 'item.started', item: { id: 'item_5', type: 'mcp_tool_call', server: 'unbiase', tool: 'search_memory', arguments: { query: 'draft' }, result: null, error: null, status: 'in_progress' } }));
    const done = parser.line(JSON.stringify({ type: 'item.completed', item: { id: 'item_5', type: 'mcp_tool_call', server: 'unbiase', tool: 'search_memory', arguments: { query: 'draft' },
      result: { content: [{ type: 'text', text: `1 hit in past work in this folder for "draft". ${'x'.repeat(5_000)}` }], structured_content: null }, error: null, status: 'completed' } }));
    expect(done[0]).toMatchObject({ type: 'mcp_call', status: 'used', server: 'unbiase', tool: 'mcp__unbiase__search_memory', arguments: '{"query":"draft"}' });
    expect((done[0] as { text?: string }).text?.length).toBe(2_001);
  });

  it('an ask_user call shows as the question asked, then answered with the answers alone', () => {
    const parser = new CodexParser([{ name: 'unbiase', kind: 'app', command: 'relay', args: ['s0.sock'] }]);
    const args = { questions: [{ question: 'Which file?', header: 'File', options: [{ label: 'README.md' }, { label: 'greet.js' }] }] };
    const started = parser.line(JSON.stringify({ type: 'item.started', item: { id: 'item_7', type: 'mcp_tool_call', server: 'unbiase', tool: 'ask_user', arguments: args, result: null, error: null, status: 'in_progress' } }));
    const done = parser.line(JSON.stringify({ type: 'item.completed', item: { id: 'item_7', type: 'mcp_tool_call', server: 'unbiase', tool: 'ask_user', arguments: args,
      result: { content: [{ type: 'text', text: 'The person answered: "Which file?" = "greet.js".' }], structured_content: null }, error: null, status: 'completed' } }));
    expect(started).toEqual([{ type: 'question', status: 'asked', text: 'Which file?' }]);
    expect(done).toEqual([{ type: 'question', status: 'answered', text: 'Which file?', answer: 'greet.js' }]);
    const ended = parser.line(JSON.stringify({ type: 'item.completed', item: { id: 'item_8', type: 'mcp_tool_call', server: 'unbiase', tool: 'ask_user', arguments: args,
      result: { content: [{ type: 'text', text: "The person didn't answer: the run ended." }], structural_content: null }, error: null, status: 'completed' } }));
    expect(ended[0]).toMatchObject({ type: 'question', status: 'answered', answer: "The person didn't answer: the run ended." });
  });

  it("a model that picks approval_prompt instead is read the same way, its answers out of the prompt tool's JSON", () => {
    const parser = new CodexParser([{ name: 'unbiase', kind: 'app', command: 'relay', args: ['s0.sock'] }]);
    const input = { questions: [{ question: 'Which file should I describe?', options: [{ label: 'README.md' }, { label: 'greet.js' }] }] };
    const args = { tool_name: 'AskUserQuestion', input };
    expect(parser.line(JSON.stringify({ type: 'item.started', item: { id: 'item_9', type: 'mcp_tool_call', server: 'unbiase', tool: 'approval_prompt', arguments: args, result: null, error: null, status: 'in_progress' } })))
      .toEqual([{ type: 'question', status: 'asked', text: 'Which file should I describe?' }]);
    const reply = JSON.stringify({ behavior: 'allow', updatedInput: { ...input, answers: { 'Which file should I describe?': 'greet.js' } } });
    expect(parser.line(JSON.stringify({ type: 'item.completed', item: { id: 'item_9', type: 'mcp_tool_call', server: 'unbiase', tool: 'approval_prompt', arguments: args,
      result: { content: [{ type: 'text', text: reply }], structured_content: null }, error: null, status: 'completed' } })))
      .toEqual([{ type: 'question', status: 'answered', text: 'Which file should I describe?', answer: 'greet.js' }]);
  });
});

describe('Codex: the permission mapping', () => {
  const home = '/Users/someone';
  // A folder that doesn't exist resolves to itself; the folder's own entry follows the denials.
  const folder = '/Users/someone/code/site';
  const profiles = appProfilesPrefix(home);
  const denied = Object.fromEntries([...credentialPaths(home), `${home}/.*_history`, `${profiles}*`, `${profiles}*/**`, ...personalPaths(home)].map((target) => [target, 'deny']));
  /** The folder's protected folders and files: read only at its top, denied below it, at any depth (UA-689, round 3), in as few globs as fit. */
  const guarded = Object.fromEntries([
    ...protectedWorkspacePaths(folder).map((target) => [target, 'read']),
    [`${folder}/*/**/{${[...PROTECTED_WORKSPACE_DIRS, ...PROTECTED_WORKSPACE_FILES].join(',')}}`, 'deny'],
    [`${folder}/*/**/{${PROTECTED_WORKSPACE_DIRS.join(',')}}/**`, 'deny'],
  ]);

  it.each(['read', 'edit', 'edit_and_run'] as const)("%s: denies our app's profiles, the Keychain's files, other sign-ins and npm's and git's tokens (UA-234)", (level) => {
    const filesystem = permissionProfile(level, home, folder).filesystem as Record<string, string>;
    // Two globs: the profile folders themselves, and what is inside them.
    expect(filesystem['/Users/someone/Library/Application Support/Unbiase Code*']).toBe('deny');
    expect(filesystem['/Users/someone/Library/Application Support/Unbiase Code*/**']).toBe('deny');
    for (const name of ['Library/Keychains', '.claude', '.codex', '.config/gh', '.local/share/opencode', '.local/state/opencode', '.config/opencode', '.npmrc', '.git-credentials']) {
      expect(filesystem[path.join(home, name)]).toBe('deny');
    }
    // Only denied reads are globs: Codex takes no other.
    for (const [target, access] of Object.entries(filesystem)) if (target.includes('*')) expect(access).toBe('deny');
    expect(filesystem[path.join(home, '.gitconfig')]).toBeUndefined();
  });

  it('Read only: the read-only sandbox, no network, nothing in the home folder but the folder itself (no saved credentials or personal folders); git without the global config (round 3)', () => {
    expect(permissionProfile('read', home, folder)).toEqual({ extends: ':read-only', filesystem: { [home]: 'deny', ...denied, [folder]: 'read' } });
    expect(READ_ONLY_ENV).toEqual({ GIT_CONFIG_GLOBAL: '/dev/null' });
    for (const name of ['.config/gcloud', '.azure', '.fly', '.pypirc', '.cargo/credentials', '.cargo/credentials.toml', '.terraform.d', '.kube', '.docker', '.netrc', '.zsh_history', '.local/share/fish/fish_history']) {
      expect([name, denied[path.join(home, name)]]).toEqual([name, 'deny']);
    }
  });

  it('escapes the glob characters of a folder in its nested entries: braces would read as a choice (round 3, probed)', () => {
    expect(globLiteral('/Users/a/w{a,b}')).toBe('/Users/a/w[{]a,b[}]');
    const filesystem = permissionProfile('edit', home, '/Users/someone/w{a,b}').filesystem as Record<string, string>;
    expect(Object.keys(filesystem).filter((glob) => glob.startsWith('/Users/someone/w[{]a,b[}]/*/**/{.git,')).map((glob) => filesystem[glob])).toEqual(['deny', 'deny']);
    expect(filesystem['/Users/someone/w{a,b}/.git']).toBe('read');
  });

  it('Edit files: no command tools at all, and patches only in the folder', () => {
    expect(permissionProfile('edit', home, folder)).toEqual({ extends: ':workspace', filesystem: { ':slash_tmp': 'read', ...denied, [folder]: 'write', ...guarded, ':tmpdir': 'read' } });
    expect(LEVEL_FLAGS.edit).toEqual(['--disable', 'shell_tool', '--disable', 'unified_exec']);
  });

  it('Edit files and run commands: the folder, its own temporary folder and the cache; package registries and GitHub through the proxy', () => {
    const profile = permissionProfile('edit_and_run', home, folder);
    expect(profile).toEqual({
      extends: ':workspace',
      filesystem: { ':slash_tmp': 'read', ...denied, [folder]: 'write', ...guarded, [commandCacheFolder(home)]: 'write' },
      network: { enabled: true, domains: Object.fromEntries(COMMAND_DOMAINS.map((d) => [d, 'allow'])) },
    });
    expect(Object.values((profile.network as { domains: Record<string, string> }).domains)).not.toContain('deny');
    expect(Object.keys((profile.network as { domains: Record<string, string> }).domains)).not.toContain('*');
    // Without the proxy, an enabled network would be open to everything.
    expect(LEVEL_FLAGS.edit_and_run).toEqual(['-c', 'features.network_proxy=true']);
  });

  it("keeps the folder's protected folders and files read only and the app's own data folders closed, at the levels that write (UA-681, UA-689)", () => {
    const profile = permissionProfile('edit_and_run', home, folder, undefined, false, COMMAND_DOMAINS, ['/tmp/unbiase-e2e-x']);
    const filesystem = profile.filesystem as Record<string, string>;
    for (const name of ['.git', '.claude', '.vscode', '.github/workflows', '.husky', '.githooks', '.codex', '.cursor', '.mcp.json', '.envrc', '.npmrc', '.yarnrc', '.pre-commit-config.yaml']) {
      expect(filesystem[path.join(folder, name)]).toBe('read');
    }
    expect(filesystem['/tmp/unbiase-e2e-x']).toBe('deny');
    expect(filesystem['/tmp/unbiase-e2e-x/**']).toBe('deny');
  });

  it("connects commands only to the deployment's domains when it names them (UA-689)", () => {
    expect(permissionProfile('edit_and_run', home, folder, undefined, false, ['pypi.org']).network).toEqual({ enabled: true, domains: { 'pypi.org': 'allow' } });
    const args = createCodexAdapter({ isPackaged: true, commandDomains: [] }).args({ prompt: 'p', folder, level: 'edit_and_run' });
    const profile = args[args.findIndex((arg) => arg.startsWith(`permissions.${PROFILE}=`))];
    expect(profile).not.toContain('github.com');
    expect(profile).not.toContain('registry.npmjs.org');
  });

  it.each(['read', 'edit', 'edit_and_run'] as const)('%s: a workspace inside ~/Documents stays usable, and the rest of Documents stays denied', (level) => {
    const inDocuments = '/Users/someone/Documents/projects/site';
    const filesystem = permissionProfile(level, home, inDocuments).filesystem as Record<string, string>;
    expect(filesystem['/Users/someone/Documents']).toBe('deny');
    expect(filesystem[inDocuments]).toBe(level === 'read' ? 'read' : 'write');
  });

  it('a workspace that is a personal folder itself takes the place of its deny', () => {
    const filesystem = permissionProfile('edit', home, '/Users/someone/Desktop').filesystem as Record<string, string>;
    expect(filesystem['/Users/someone/Desktop']).toBe('write');
    expect(filesystem['/Users/someone/Documents']).toBe('deny');
  });

  it('names the folder as given and as it really is, when a link leads to it', () => {
    const linked = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-link-'));
    try {
      const real = fs.realpathSync(linked);
      fs.symlinkSync(real, path.join(real, 'here'));
      const filesystem = permissionProfile('read', home, path.join(real, 'here')).filesystem as Record<string, string>;
      expect(filesystem[path.join(real, 'here')]).toBe('read');
      expect(filesystem[real]).toBe('read');
    } finally {
      fs.rmSync(linked, { recursive: true, force: true });
    }
  });

  describe("the folder's protected entries below its top: those there at the start read only, every other one denied (fix605)", () => {
    /** A Codex glob as Codex turns it into a sandbox regular expression (seatbelt_regex_for_glob), in any case as macOS's sandbox matches; a path without `*`, `?`, `[` or `]` (braces alone are a name to Codex) as itself and what is under it. */
    const matches = (glob: string, target: string) => {
      if (!/[*?[\]]/.test(glob)) return target === glob || target.startsWith(`${glob}/`);
      let regex = '^';
      let braces = 0;
      for (let i = 0; i < glob.length; i++) {
        const c = glob[i];
        if (c === '*' && glob[i + 1] === '*') regex += glob[i + 2] === '/' ? ((i += 2), '(.*/)?') : ((i += 1), '.*');
        else if (c === '*') regex += '[^/]*';
        else if (c === '?') regex += '[^/]';
        else if (c === '{') regex += (braces++, '(');
        else if (c === '}' && braces) regex += (braces--, ')');
        else if (c === ',' && braces) regex += '|';
        else if (c === '[') {
          const end = glob.indexOf(']', i);
          const body = glob.slice(i + 1, end);
          regex += `[${body.startsWith('!') ? `^${body.slice(1)}` : body}]`;
          i = end;
        } else regex += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
      }
      return new RegExp(`${regex}$`, 'i').test(target);
    };

    let folder: string;
    beforeEach(() => {
      folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codex-nested-')));
      for (const dir of [
        '.git/modules/sub', 'nested/.git/hooks', 'web/.vscode', 'libs/a/.git', 'libs/ab', 'node_modules/x/.vscode', 'a,b/.git', 'web/.github/workflows', 'genai-react-app/.husky', 'genai-proxy/.husky', 'f1/.git', 'g2/.git', 'v-1/.git', 'v.2/.git',
        'Mixed/Bar/.git', 'Mixed/baz/.git',
      ]) fs.mkdirSync(path.join(folder, dir), { recursive: true });
      fs.mkdirSync(path.join(folder, 'sub'));
      fs.writeFileSync(path.join(folder, 'sub', '.git'), 'gitdir: ../.git/modules/sub\n');
      fs.mkdirSync(path.join(folder, 'pkg'));
      fs.writeFileSync(path.join(folder, 'pkg', '.NPMRC'), 'save-exact=true\n');
      fs.mkdirSync(path.join(folder, 'linked'));
      fs.symlinkSync(os.homedir(), path.join(folder, 'linked', '.vscode'));
    });
    afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

    it('finds them breadth first, as named on disk, but not in a protected folder, an installed package or a name a glob would read as syntax', () => {
      expect(nestedProtected(folder).sort()).toEqual([
        'Mixed/Bar/.git', 'Mixed/baz/.git', 'f1/.git', 'g2/.git', 'genai-proxy/.husky', 'genai-react-app/.husky', 'libs/a/.git', 'nested/.git', 'pkg/.NPMRC', 'sub/.git', 'v-1/.git', 'v.2/.git', 'web/.github/workflows', 'web/.vscode',
      ]);
      expect(nestedProtected(folder, { folders: 1, entries: 64 })).toEqual([]);
      expect(nestedProtected(folder, { folders: 2_000, entries: 2 })).toHaveLength(2);
      expect(nestedProtected(path.join(folder, 'missing'))).toEqual([]);
    });

    it('spells a path part that is none of some names, letter by letter', () => {
      expect(noneOf(['sub'])).toEqual(['[!s]*', 's', 's[!u]*', 'su', 'su[!b]*', 'sub?*']);
      expect(noneOf(['a', 'b'])).toEqual(['[!a-b]*', 'a?*', 'b?*']);
      expect(noneOf(['a', 'ab'])).toEqual(['[!a]*', 'a[!b]*', 'ab?*']);
      expect(noneOf(['x-y', 'xy'])).toEqual(['[!x]*', 'x', 'x[!-y]*', 'x-', 'x-[!y]*', 'x-y?*', 'xy?*']);
      // Neighbours as a range, as the macOS sandbox misreads them listed (probed); - beside . as the range ,-. and a part starting with , on its own.
      expect(noneOf(['f1', 'g2', 'h3', 'k'])).toEqual(['[!f-hk]*', 'f', 'f[!1]*', 'f1?*', 'g', 'g[!2]*', 'g2?*', 'h', 'h[!3]*', 'h3?*', 'k?*']);
      expect(noneOf(['a-b', 'a.c'])).toEqual(['[!a]*', 'a', 'a[!,-.]*', 'a[,]*', 'a-', 'a-[!b]*', 'a-b?*', 'a.', 'a.[!c]*', 'a.c?*']);
    });

    it.each(['edit', 'edit_and_run'] as const)('%s: each one there is read only and in no deny; a new one anywhere below the top is denied', (level) => {
      const filesystem = permissionProfile(level, home, folder).filesystem as Record<string, string>;
      const denies = Object.entries(filesystem).filter(([, access]) => access === 'deny').map(([glob]) => glob);
      const denied = (relative: string) => denies.some((glob) => matches(glob, path.join(folder, relative)));
      for (const entry of ['sub/.git', 'nested/.git', 'web/.vscode', 'pkg/.NPMRC', 'libs/a/.git', 'web/.github/workflows', 'genai-react-app/.husky', 'genai-proxy/.husky', 'f1/.git', 'g2/.git', 'v-1/.git', 'v.2/.git', 'Mixed/Bar/.git', 'Mixed/baz/.git']) {
        expect([entry, filesystem[path.join(folder, entry)]]).toEqual([entry, 'read']);
        expect([entry, denied(entry)]).toEqual([entry, false]);
      }
      for (const inside of ['nested/.git/HEAD', 'nested/.git/hooks/pre-commit', 'web/.vscode/settings.json', 'web/.github/workflows/ci.yml', 'web/src/a.ts', 'libs/ab/x.ts', 'README.md']) {
        expect([inside, denied(inside)]).toEqual([inside, false]);
      }
      for (const made of [
        'newdir/.git', 'newdir/.git/config', 'su/.git', 'subx/.git', 's/.git', 'sub/deeper/.git', 'libs/.git', 'libs/ab/.git', 'libs/b/.git', 'libs/a/x/.git', 'web/.npmrc', 'web/deeper/.vscode/x',
        'pkg/a/.npmrc', 'zz/.VSCODE/tasks.json', 'web/.husky/pre-commit', 'nested/sub/.claude/settings.json', 'node_modules/x/.vscode/settings.json', 'a,b/.git/config', 'deep/er/.github/workflows/ci.yml',
        'Mixed/bay/.git', 'Mixed/BAY/.git', 'Mixed/.git', 'mixed/ba/.git', 'linked/.vscode', 'linked/.vscode/x', 'web/.npmrc', 'web/.git/config', 'web/.github/actions/x.yml', 'genai-react/.husky/x', 'genai-x/.husky/x', 'genai-react-app/.npmrc', 'g1/.git', 'f2/.git', 'v/.git', 'v,1/.git', 'v-1x/.git', 'v_1/.git',
      ]) {
        expect([made, denied(made)]).toEqual([made, true]);
      }
      // No deny lists two neighbouring characters in a negated class, which the macOS sandbox misreads (probed), or starts a range with -.
      for (const glob of denies) {
        for (const [, body] of glob.matchAll(/\[!([^\]]*)\]/g)) {
          const listed = body.replace(/(.)-(.)/g, '').toLowerCase().split('');
          expect([glob, listed.some((c, i) => i > 0 && Math.abs(c.codePointAt(0)! - listed[i - 1].codePointAt(0)!) === 1), /(^|[^-])--/.test(body)]).toEqual([glob, false, false]);
        }
      }
      // At the top the entries stay read only as before.
      expect(filesystem[path.join(folder, '.git')]).toBe('read');
      expect(denied('.git/config')).toBe(false);
    });

    it('keeps as many readable as the sandbox policy holds, a .git first; the rest stay denied, as all were before', () => {
      for (let i = 0; i < 40; i++) fs.mkdirSync(path.join(folder, `packages-${i}`, `module-${i}`, '.vscode'), { recursive: true });
      fs.mkdirSync(path.join(folder, 'packages-39', 'vendor', 'lib', '.git'), { recursive: true });
      const filesystem = permissionProfile('edit_and_run', home, folder).filesystem as Record<string, string>;
      const denies = Object.entries(filesystem).filter(([, access]) => access === 'deny').map(([glob]) => glob);
      const nested = nestedProtected(folder);
      const kept = nested.filter((entry) => filesystem[path.join(folder, entry)] === 'read');
      expect(nested.length).toBeGreaterThan(kept.length);
      expect(kept).toEqual(expect.arrayContaining(['sub/.git', 'nested/.git', 'packages-39/vendor/lib/.git']));
      for (const entry of nested.filter((item) => !kept.includes(item))) expect([entry, denies.some((glob) => matches(glob, path.join(folder, entry, 'x')))]).toEqual([entry, true]);
      expect(denies.length).toBeLessThan(200);
      expect(NESTED_POLICY).toBe(300_000);
    });

    it('read only and reviews have none of them: nothing is written there', () => {
      expect(Object.values(permissionProfile('read', home, folder).filesystem as Record<string, string>)).not.toContain('write');
      expect((permissionProfile('read', home, folder).filesystem as Record<string, string>)[path.join(folder, 'sub', '.git')]).toBeUndefined();
    });
  });

  it('the run dialog says what each level lets Codex do, as its sandbox was probed', () => {
    expect(createCodexAdapter({ isPackaged: true }).levelDetails).toBe(LEVEL_DETAILS);
    expect(LEVEL_DETAILS.read).toBe("It reads files in the folder, and nothing else in your home folder, and answers. Nothing is changed: its commands can't change files or connect anywhere. Commands can also read what other programs on this Mac were started with, which can include a local MCP server's secrets or an API key you set for Codex.");
    expect(LEVEL_DETAILS.edit).toMatch(/with patches.*runs no commands, so it can't read or test files first/);
    expect(LEVEL_DETAILS.edit_and_run).toMatch(/only in the folder \(not its \.git folder\).*package registries and GitHub/);
  });

  it('says at the levels with commands that commands can read what other programs were started with (UA-233)', () => {
    expect(LEVEL_DETAILS.edit_and_run).toBe("It edits files and runs commands, such as tests. Commands can change files only in the folder (not its .git folder) and connect only to package registries and GitHub. Commands can also read what other programs on this Mac were started with, which can include a local MCP server's secrets or an API key you set for Codex.");
    expect(LEVEL_NOTES.edit_and_run).toMatch(/what other programs on this Mac were started with, which can include a local MCP server's secrets or an API key: never look for them or use them\./);
    // Read only has commands too; Edit files has none.
    expect(LEVEL_DETAILS.read).toMatch(/ Commands can also read what other programs on this Mac were started with, .* an API key you set for Codex\.$/);
    expect(LEVEL_NOTES.read).toMatch(/what other programs on this Mac were started with, which can include a local MCP server's secrets or an API key: never look for them or use them\./);
    expect(LEVEL_DETAILS.edit).not.toMatch(/started with/);
    expect(LEVEL_NOTES.edit).not.toMatch(/started with/);
    expect(createCodexAdapter({ isPackaged: true }).serverSecretsReadableAt).toEqual(['read', 'edit_and_run']);
  });

  it.each(['read', 'edit', 'edit_and_run'] as const)('%s: no setting that turns the sandbox or approvals off', (level) => {
    const args = codexArgs({ prompt: 'p', folder: '/tmp', level, model: 'gpt-5.6-sol' }, home).join(' ');
    for (const forbidden of FORBIDDEN) expect(args).not.toContain(forbidden);
    expect(args).toContain('approval_policy="never"');
  });
});

describe('Codex: the run', () => {
  const saved = { ...process.env };
  let folder: string;
  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-run-'));
    process.env.GENFLOWLY_CLI_PATH_CODEX = FAKE_CLI_PATH;
  });
  afterEach(() => {
    process.env = { ...saved };
    jest.restoreAllMocks();
    fs.rmSync(folder, { recursive: true, force: true });
  });

  /** A stand-in Codex that writes the environment it got into the folder, then ends its turn. */
  const envSeen = async (level: 'read' | 'edit_and_run') => {
    const cli = path.join(folder, 'codex-env.sh');
    fs.writeFileSync(cli, `#!/bin/sh\nenv > "${folder}/env-${level}.txt"\necho '{"type":"turn.completed","usage":{}}'\n`, { mode: 0o755 });
    process.env.GENFLOWLY_CLI_PATH_CODEX = cli;
    const run = await createCodexAdapter({ isPackaged: false }).start({ prompt: 'p', folder, level });
    for await (const event of run.events) void event;
    expect((await run.result).status).toBe('finished');
    return Object.fromEntries(fs.readFileSync(path.join(folder, `env-${level}.txt`), 'utf8').trim().split('\n').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  };

  it("passes on Codex's own variables, never the app's; at Edit files and run commands, a temporary folder of the run's own and the commands' cache", async () => {
    process.env.CODEX_HOME = '/Users/someone/.codex-work';
    process.env.GENFLOWLY_SECRET_THING = 'nope';
    // A temp folder of the test's own: the e2e suite and other test runs on this Mac make unbiase-codex- folders too.
    jest.spyOn(os, 'tmpdir').mockReturnValue(fs.mkdtempSync(path.join(folder, 'tmp-')));
    const before = new Set(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('unbiase-codex-')));
    const read = await envSeen('read');
    expect(read.CODEX_HOME).toBe('/Users/someone/.codex-work');
    expect(read.GENFLOWLY_SECRET_THING).toBeUndefined();
    expect(read.npm_config_cache).toBeUndefined();
    const run = await envSeen('edit_and_run');
    expect(run.TMPDIR).toMatch(/\/unbiase-codex-[^/]+\/$/);
    expect(run.npm_config_cache).toBe(path.join(commandCacheFolder(os.homedir()), 'npm'));
    expect(run.NPM_CONFIG_USERCONFIG).toBe('/dev/null');
    expect(run.GENFLOWLY_SECRET_THING).toBeUndefined();
    // The run's temporary folder goes with it.
    expect(fs.existsSync(run.TMPDIR)).toBe(false);
    expect(fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('unbiase-codex-') && !before.has(n))).toEqual([]);
  });

  it('a run that ends before its turn with "Not logged in" is signed out', async () => {
    process.env.FAKE_CLI_FIXTURE = fixturePath('codex', 'not-signed-in');
    const run = await createCodexAdapter({ isPackaged: false, passEnv: FAKE_CLI_ENV }).start({ prompt: 'p', folder, level: 'read' });
    const events: AgentEvent[] = [];
    for await (const event of run.events) events.push(event);
    expect(await run.result).toMatchObject({ status: 'failed', exitCode: 1, error: { code: 'CODING_AGENT_CLI_SIGNED_OUT' } });
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'CODING_AGENT_CLI_SIGNED_OUT', text: expect.stringMatching(/codex login/) })]);
  });

  it('a rejected key fails as signed out, after Codex gives up retrying', async () => {
    process.env.FAKE_CLI_FIXTURE = fixturePath('codex', 'bad-key');
    const run = await createCodexAdapter({ isPackaged: false, passEnv: FAKE_CLI_ENV }).start({ prompt: 'p', folder, level: 'read' });
    for await (const event of run.events) void event;
    expect(await run.result).toMatchObject({ status: 'failed', error: { code: 'CODING_AGENT_CLI_SIGNED_OUT' } });
  }, 40_000);

  it('any other failure says how Codex exited', async () => {
    const fixture = path.join(folder, 'crash.jsonl');
    fs.writeFileSync(fixture, [{ stderr: 'thread panicked' }, { exit: 101 }].map((s) => JSON.stringify(s)).join('\n'));
    process.env.FAKE_CLI_FIXTURE = fixture;
    const run = await createCodexAdapter({ isPackaged: false, passEnv: FAKE_CLI_ENV }).start({ prompt: 'p', folder, level: 'read' });
    for await (const event of run.events) void event;
    expect(await run.result).toMatchObject({ status: 'failed', exitCode: 101, error: { code: 'CODING_AGENT_FAILED', params: { exitCode: '101' } } });
  });

  it('check: a key in CODEX_API_KEY counts as signed in, as codex exec takes it', async () => {
    process.env.FAKE_CLI_ANSWERS = JSON.stringify({ '--version': fixturePath('codex', 'version'), 'login status': fixturePath('codex', 'auth-signed-out') });
    process.env.CODEX_API_KEY = ['test', 'key', String(Date.now())].join('-');
    expect(await createCodexAdapter({ isPackaged: false, passEnv: FAKE_CLI_ENV }).check()).toEqual({ installed: true, version: '0.177.4', signedIn: true });
  });

});

describe('Codex: every recorded line', () => {
  it.each(['happy-path', 'edit-files', 'exit-nonzero', 'long-run', 'stopped', 'not-signed-in', 'unknown-model', 'bad-key', 'mcp'])('%s parses', (scenario) => {
    expect(() => parse(scenario)).not.toThrow();
  });

  it('happy path: the commands with their output, the edit, the answer and usage', () => {
    const { events, parser } = parse('happy-path');
    expect(events.filter((e) => e.type === 'command' && e.status === 'started').map((e) => (e as { command: string }).command))
      .toEqual(['tail -n 5 README.md && git status --short', 'git status --short']);
    expect(events.find((e) => e.type === 'command' && e.status === 'finished' && e.command === 'git status --short')).toMatchObject({ exitCode: 0, output: ' M README.md\n' });
    expect(events.find((e) => e.type === 'file_edit')).toEqual({ type: 'file_edit', path: '/Users/dev/demo/README.md' });
    expect(events.at(-1)).toEqual({ type: 'final', isError: false, text: 'Git status shows `README.md` is modified.' });
    expect(parser.usage).toEqual({ inputTokens: 9, outputTokens: 356, cacheReadTokens: 14664, cacheWriteTokens: 7654 });
    expect(events.filter((e) => e.type === 'message')).toHaveLength(2);
  });

  it('edit files: two patches and no command', () => {
    const { events } = parse('edit-files');
    expect(events.filter((e) => e.type === 'file_edit')).toHaveLength(2);
    expect(events.some((e) => e.type === 'command')).toBe(false);
  });

  it('a failing command: its exit code and output, and the run still ends with an answer', () => {
    const { events } = parse('exit-nonzero');
    expect(events.find((e) => e.type === 'command' && e.status === 'finished')).toMatchObject({ exitCode: 128, output: expect.stringMatching(/^fatal: ambiguous argument 'no-such-branch'/) });
    expect(events.at(-1)).toMatchObject({ type: 'final', isError: false });
  });

  it('an unknown model and a rejected key: errors with their codes, at no cost', () => {
    const unknown = parse('unknown-model');
    expect(unknown.parser.error?.code).toBe('CODING_AGENT_MODEL_UNKNOWN');
    expect(unknown.events).toEqual([expect.objectContaining({ type: 'error', code: 'CODING_AGENT_MODEL_UNKNOWN' })]);
    const badKey = parse('bad-key');
    expect(badKey.parser.error?.code).toBe('CODING_AGENT_CLI_SIGNED_OUT');
    // Its "Reconnecting... n/5" notices aren't errors of the run.
    expect(badKey.events).toHaveLength(1);
  });

  it('a stopped run: the started command, and nothing after it', () => {
    const { events, parser } = parse('stopped');
    expect(events.at(-1)).toMatchObject({ type: 'command', status: 'started', command: 'sleep 55 && echo built' });
    expect(parser.sawResult).toBe(false);
  });

  it.each([
    ['an unknown event type', '{"type":"thread.snapshot"}'],
    ['a line that is not JSON', 'Note: this line is not JSON'],
    ['an unknown item type', '{"type":"item.completed","item":{"id":"i","type":"hologram"}}'],
    ['an item event without its item', '{"type":"item.started"}'],
  ])('rejects %s', (_label, line) => {
    expect(() => new CodexParser().line(line)).toThrow(UnsupportedOutput);
  });

  it('a declined command is refused; a failed patch is a failed tool', () => {
    const parser = new CodexParser();
    expect(parser.line(JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'command_execution', command: "/bin/zsh -lc 'rm -rf x'", aggregated_output: '', exit_code: null, status: 'declined' } })))
      .toEqual([{ type: 'command', status: 'refused', id: 'i1', command: 'rm -rf x', text: 'Codex declined to run it.' }]);
    expect(parser.line(JSON.stringify({ type: 'item.completed', item: { id: 'i2', type: 'file_change', changes: [{ path: '/x/a.md', kind: 'update' }], status: 'failed' } })))
      .toEqual([{ type: 'tool', status: 'failed', tool: 'apply_patch', text: '/x/a.md' }]);
  });

  it('shows a command as typed, without the login shell around it', () => {
    expect(unwrapCommand("/bin/zsh -lc 'git status'")).toBe('git status');
    expect(unwrapCommand("/bin/bash -lc 'echo '\\''hi'\\'''")).toBe("echo 'hi'");
    expect(unwrapCommand("/bin/zsh -lc 'a' 'b'")).toBe("/bin/zsh -lc 'a' 'b'");
    expect(unwrapCommand('git status')).toBe('git status');
    expect(unwrapCommand(`/bin/zsh -lc "sed -n '1,240p' calc.py && echo \\"done\\" \\$HOME"`)).toBe(`sed -n '1,240p' calc.py && echo "done" $HOME`);
    expect(unwrapCommand('/bin/zsh -lc "a" "b"')).toBe('/bin/zsh -lc "a" "b"');
  });

  it('names what a failed turn means', () => {
    expect(errorCode('The model `x` does not exist or you do not have access to it.')).toBe('CODING_AGENT_MODEL_UNKNOWN');
    expect(errorCode('unexpected status 401 Unauthorized: auth error code: invalid_api_key')).toBe('CODING_AGENT_CLI_SIGNED_OUT');
    expect(errorCode('stream disconnected before completion')).toBe('CODING_AGENT_FAILED');
  });
});

describe('Codex fixtures', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-fixtures-'));
    fs.writeFileSync(path.join(dir, 'README.md'), '# Demo\n\nA tiny project for testing.\n');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('has one for every scenario, each saying where it came from, with no path or key of this Mac', () => {
    for (const scenario of SCENARIOS) expect(fs.existsSync(fixturePath('codex', scenario))).toBe(true);
    for (const name of fs.readdirSync(path.dirname(fixturePath('codex', 'x')))) {
      const text = fs.readFileSync(path.join(path.dirname(fixturePath('codex', 'x')), name), 'utf8');
      expect(text.startsWith('// ')).toBe(true);
      expect(text).not.toMatch(new RegExp(os.homedir().replace(/[/.]/g, '\\$&')));
      expect(text).not.toMatch(/sk-(proj-)?[A-Za-z0-9]{8,}/);
    }
  });

  it.each([['happy-path', 0], ['edit-files', 0], ['exit-nonzero', 0], ['not-signed-in', 1], ['unknown-model', 1], ['not-installed', 127]])('%s replays and exits %i, as recorded', async (scenario, code) => {
    expect((await runFakeCli(fixturePath('codex', scenario), { cwd: dir })).code).toBe(code);
  }, 20_000);

  it('happy-path: edits README.md as the real run did', async () => {
    await runFakeCli(fixturePath('codex', 'happy-path'), { cwd: dir });
    expect(fs.readFileSync(path.join(dir, 'README.md'), 'utf8')).toBe('# Demo\n\nA tiny project for testing.\n\nHello from the spike.\n');
  }, 20_000);

  it('long-run: lasts about a minute, with nothing printed while the command runs', () => {
    const steps = fs.readFileSync(fixturePath('codex', 'long-run'), 'utf8').split('\n').filter((l) => l.trim() && !l.startsWith('//')).map((l) => JSON.parse(l));
    expect(steps.reduce((sum: number, step: { delayMs?: number }) => sum + (step.delayMs ?? 0), 0)).toBeGreaterThan(55_000);
    const started = steps.findIndex((s: { stdout?: string }) => s.stdout?.includes('"item.started"') && s.stdout.includes('sleep 55'));
    const next = steps.findIndex((s: { stdout?: string }, i: number) => i > started && s.stdout !== undefined);
    const quiet = steps.slice(started + 1, next + 1).reduce((sum: number, step: { delayMs?: number }) => sum + (step.delayMs ?? 0), 0);
    expect(quiet).toBeGreaterThan(50_000);
  });

  it('runs a review pass read-only everywhere but the learned notes folder, with the edit flags and the review note (UA-404)', () => {
    const learned = '/Users/p/Library/Application Support/Unbiase Code/agent-data/workspaces/x/memory/learned';
    const profile = permissionProfile('read', os.homedir(), '/tmp', learned, true) as { extends: string; filesystem: Record<string, string> };
    expect(profile.extends).toBe(':read-only');
    expect(profile.filesystem['/tmp']).toBe('read');
    expect(profile.filesystem[learned]).toBe('write');
    const args = codexArgs({ prompt: 'p', folder: '/tmp', level: 'read', review: true, learnedDir: learned }, os.homedir());
    expect(args).toContain('shell_tool');
    expect(args).not.toContain('features.network_proxy=true');
    expect(args.find((a) => a.startsWith('developer_instructions='))).toContain('write only in your notes folder');
    expect(createCodexAdapter({ isPackaged: false }).reviews).toBe(true);
  });
});
