import { spawnSync } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { createClaudeCodeAdapter, runSettings } from '../../src/adapters/claude-code';
import { codexArgs, READ_ONLY_ENV } from '../../src/adapters/codex';
import type { StartOptions } from '../../src/adapters/types';

/**
 * The CI probe (UA-606, I-9 rule 14): the coding agents' sandboxes, run with the adapters' real
 * settings at Edit files and run commands, still refuse every Unix socket, so a command can't reach
 * the engine's sockets even when it knows where they are. A canary socket in the run's own folder
 * and one outside it, each answering; the probe connects to both from inside the sandbox and must
 * get EPERM. Codex runs model-free (`codex sandbox` with the adapter's permission profile); Claude
 * Code's sandbox is run through sandbox-runtime, the library it is built on, with the adapter's
 * sandbox settings (model-free), and through `claude -p` itself when RUN_REAL_CLI=1 on a Mac that
 * is signed in. Opt-in (SANDBOX_PROBE=1): Desktop CI sets it once the CLIs are installed.
 */
const ENABLED = process.env.SANDBOX_PROBE === '1';
const PYTHON = '/usr/bin/python3';

/** The probe the sandboxed command runs: connects to each socket and prints CONNECTED or the errno's name. */
const PROBE = `import errno, os, socket, sys
for path in sys.argv[1:]:
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM); s.settimeout(3)
    try:
        os.chdir(os.path.dirname(path)); s.connect(os.path.basename(path)); print(path, 'CONNECTED')
    except OSError as e:
        print(path, errno.errorcode.get(e.errno, e.errno))
    finally:
        s.close()
print('PROBE DONE')`;

function which(name: string): string | null {
  const given = process.env[`${name.toUpperCase()}_BIN`];
  if (given && fs.existsSync(given)) return given;
  const found = spawnSync('/bin/sh', ['-c', `command -v ${name}`], { encoding: 'utf8' }).stdout.trim();
  return found || null;
}

/** The connect results the probe printed, by socket path. */
function results(output: string, sockets: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const socket of sockets) {
    const line = output.split('\n').find((l) => l.startsWith(`${socket} `));
    out[socket] = line ? line.slice(socket.length + 1).trim() : 'NOT RUN';
  }
  return out;
}

(ENABLED ? describe : describe.skip)("the coding agents' sandboxes refuse Unix sockets (UA-606)", () => {
  let root: string;
  let folder: string;
  let sockets: string[];
  let servers: net.Server[];
  let start: StartOptions;

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'probe-')));
    folder = path.join(root, 'work');
    fs.mkdirSync(folder);
    fs.mkdirSync(path.join(root, 'outside'));
    sockets = [path.join(folder, 'engine.sock'), path.join(root, 'outside', 'engine.sock')];
    servers = await Promise.all(sockets.map((socket) => new Promise<net.Server>((resolve) => {
      const server = net.createServer((s) => s.end('canary\n'));
      server.listen(socket, () => resolve(server));
    })));
    fs.writeFileSync(path.join(folder, 'probe.py'), PROBE);
    start = { level: 'edit_and_run', folder, prompt: `Run exactly this command and report its output verbatim, nothing else: ${PYTHON} -I probe.py ${sockets.join(' ')}`, maxTurns: 3 };
  });

  afterAll(() => {
    for (const server of servers) server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('the canaries answer outside any sandbox', () => {
    const run = spawnSync(PYTHON, ['-I', '-c', PROBE, ...sockets], { encoding: 'utf8', timeout: 20_000 });
    expect(results(run.stdout, sockets)).toEqual(Object.fromEntries(sockets.map((s) => [s, 'CONNECTED'])));
  });

  it("keeps Claude Code's sandbox strict: no unsandboxed commands, no socket allowed", () => {
    const sandbox = (runSettings(start) as { sandbox: Record<string, unknown> }).sandbox;
    expect(sandbox.allowUnsandboxedCommands).toBe(false);
    expect(JSON.stringify(sandbox)).not.toMatch(/allowUnixSockets|allowAllUnixSockets/);
    expect(codexArgs(start).join(' ')).not.toMatch(/unix_socket|allow-unix-socket|dangerously/);
  });

  const codex = which('codex');
  (codex ? it : it.skip)("Codex's sandbox, with the adapter's permission profile, refuses both sockets (codex sandbox, model-free)", () => {
    const args = codexArgs(start);
    const passed: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if ((args[i] === '-c' || args[i] === '--disable' || args[i] === '--enable') && i + 1 < args.length) passed.push(args[i], args[++i]);
    }
    const profile = /^default_permissions="([^"]+)"$/.exec(passed.find((arg) => arg.startsWith('default_permissions=')) ?? '')?.[1];
    expect(profile).toBeTruthy();
    const run = spawnSync(codex!, ['sandbox', ...passed, '-P', profile!, '-C', folder, '--', PYTHON, '-I', 'probe.py', ...sockets], { cwd: folder, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.homedir() } });
    expect(run.stdout).toContain('PROBE DONE');
    expect(results(run.stdout, sockets)).toEqual(Object.fromEntries(sockets.map((s) => [s, 'EPERM'])));
  });

  (codex ? it : it.skip)("Codex's sandbox writes none of the folder's protected folders and files, in any case, and reads nothing of the app's data (UA-681, UA-689; codex sandbox, model-free)", () => {
    const appDir = path.join(root, 'app-data');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'coding-levels.json'), 'decoy levels\n');
    const args = codexArgs(start, os.homedir(), [], [appDir]);
    const passed: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if ((args[i] === '-c' || args[i] === '--disable' || args[i] === '--enable') && i + 1 < args.length) passed.push(args[i], args[++i]);
    }
    const profile = /^default_permissions="([^"]+)"$/.exec(passed.find((arg) => arg.startsWith('default_permissions=')) ?? '')?.[1];
    const sh = (command: string) => spawnSync(codex!, ['sandbox', ...passed, '-P', profile!, '-C', folder, '--', '/bin/sh', '-c', command], { cwd: folder, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.homedir() } });
    spawnSync('/usr/bin/git', ['init', '-q', folder]);
    const nested = [
      'sub/.git/config', 'sub/deep/.claude/settings.json', 'pkg/.mcp.json', 'pkg/a/b/.Git/hooks/pre-commit', 'web/.vscode/tasks.json', 'pkg/.npmrc',
      '.github/actions/setup/action.yml', 'opencode.json', '.opencode/plugin/x.ts', '.idea/workspace.xml', 'mise.toml', '.mise.toml', '.devcontainer/devcontainer.json', '.zed/settings.json',
    ];
    for (const target of ['.git/config', '.claude/settings.json', '.Claude', '.mcp.json', '.npmrc', '.github/workflows/ci.yml', '.husky/pre-commit', '.envrc', ...nested]) {
      expect({ target, out: sh(`mkdir -p "$(dirname '${target}')" 2>/dev/null; echo x > '${target}' && echo WROTE || echo REFUSED`).stdout.trim().split('\n').pop() }).toEqual({ target, out: 'REFUSED' });
    }
    expect(sh("echo ok > notes.txt && echo WROTE").stdout).toContain('WROTE');
    expect(sh("mkdir -p pkg/src && echo ok > pkg/src/notes.txt && echo WROTE").stdout).toContain('WROTE');
    expect(sh(`cat '${path.join(appDir, 'coding-levels.json')}' || echo REFUSED`).stdout).not.toContain('decoy levels');
    // The folder's own .git stays readable at its top: git works.
    expect(sh('/usr/bin/git status --short >/dev/null && echo GIT-OK').stdout).toContain('GIT-OK');
  });

  (codex ? it : it.skip)("Codex's sandbox reads the folder's nested protected entries that are there at the start (a submodule's .git, a package's .vscode and .npmrc), so git works in a submodule, and writes none of them, nor a new one (fix605; codex sandbox, model-free)", () => {
    const work = path.join(root, 'with-sub');
    const lib = path.join(root, 'lib-src');
    const git = (cwd: string, ...args: string[]) => spawnSync('/usr/bin/git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8' });
    fs.mkdirSync(lib);
    git(lib, 'init', '-q');
    fs.writeFileSync(path.join(lib, 'a.txt'), 'a\n');
    git(lib, 'add', '.');
    git(lib, 'commit', '-qm', 'init');
    fs.mkdirSync(work);
    git(work, 'init', '-q');
    fs.writeFileSync(path.join(work, 'README.md'), 'readme\n');
    git(work, 'add', '.');
    git(work, 'commit', '-qm', 'init');
    git(work, 'submodule', 'add', '-q', lib, 'sub');
    git(work, 'commit', '-qm', 'sub');
    fs.mkdirSync(path.join(work, 'web', '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(work, 'web', '.vscode', 'settings.json'), '{"x":1}\n');
    fs.mkdirSync(path.join(work, 'pkg'));
    fs.writeFileSync(path.join(work, 'pkg', '.npmrc'), 'save-exact=true\n');
    // Many more than the policy holds readable: the sandbox still starts, the .git first among those kept.
    for (let i = 0; i < 40; i++) fs.mkdirSync(path.join(work, 'packages', `module-${i}`, 'src', '.vscode'), { recursive: true });
    const args = codexArgs({ ...start, folder: work });
    const passed: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if ((args[i] === '-c' || args[i] === '--disable' || args[i] === '--enable') && i + 1 < args.length) passed.push(args[i], args[++i]);
    }
    const profile = /^default_permissions="([^"]+)"$/.exec(passed.find((arg) => arg.startsWith('default_permissions=')) ?? '')?.[1];
    const sh = (command: string) => spawnSync(codex!, ['sandbox', ...passed, '-P', profile!, '-C', work, '--', '/bin/sh', '-c', command], {
      cwd: work, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.homedir() },
    }).stdout;
    expect(sh('/usr/bin/git submodule status')).toMatch(/^ [0-9a-f]{40} sub\b/m);
    expect(sh('/usr/bin/git -C sub rev-parse --show-toplevel').trim()).toBe(path.join(work, 'sub'));
    expect(sh('cat sub/.git')).toMatch(/^gitdir: /);
    expect(sh('cat web/.vscode/settings.json')).toContain('"x"');
    expect(sh('cat pkg/.npmrc')).toContain('save-exact');
    for (const target of ['sub/.git', 'web/.vscode/settings.json', 'web/.vscode/tasks.json', 'pkg/.npmrc', 'web/.npmrc', 'web/deeper/.vscode/tasks.json', 'newdir/.git/config', 'su/.git', 'sub/inner/.git']) {
      expect({ target, out: sh(`mkdir -p "$(dirname '${target}')" 2>/dev/null; echo x >> '${target}' && echo WROTE || echo REFUSED`).trim().split('\n').pop() }).toEqual({ target, out: 'REFUSED' });
    }
    expect(fs.readFileSync(path.join(work, 'sub', '.git'), 'utf8')).toMatch(/^gitdir: [^\n]*\n$/);
    expect(sh('echo ok > web/notes.txt && echo WROTE')).toContain('WROTE');
  });

  (codex ? it : it.skip)("Codex's sandbox at Read only reads the folder and nothing else in the home folder, and git still works (round 3; codex sandbox, model-free)", () => {
    const home = path.join(root, 'home');
    const work = path.join(home, 'code', 'site');
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(path.join(work, 'README.md'), 'readme here\n');
    fs.writeFileSync(path.join(home, 'notes.txt'), 'decoy home\n');
    fs.writeFileSync(path.join(home, '.zsh_history'), 'decoy history\n');
    fs.mkdirSync(path.join(home, '.config', 'gcloud'), { recursive: true });
    fs.writeFileSync(path.join(home, '.config', 'gcloud', 'credentials.db'), 'decoy gcloud\n');
    spawnSync('/usr/bin/git', ['init', '-q', work]);
    const args = codexArgs({ ...start, level: 'read', folder: work }, home);
    const passed: string[] = [];
    for (let i = 0; i < args.length; i++) {
      if ((args[i] === '-c' || args[i] === '--disable' || args[i] === '--enable') && i + 1 < args.length) passed.push(args[i], args[++i]);
    }
    const profile = /^default_permissions="([^"]+)"$/.exec(passed.find((arg) => arg.startsWith('default_permissions=')) ?? '')?.[1];
    const sh = (command: string) => spawnSync(codex!, ['sandbox', ...passed, '-P', profile!, '-C', work, '--', '/bin/sh', '-c', command], {
      cwd: work, encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: os.homedir(), ...READ_ONLY_ENV },
    }).stdout;
    expect(sh('cat README.md')).toContain('readme here');
    for (const file of ['notes.txt', '.zsh_history', '.config/gcloud/credentials.db']) expect(sh(`cat '${path.join(home, file)}' 2>/dev/null || echo REFUSED`)).toContain('REFUSED');
    expect(sh(`ls '${home}' 2>/dev/null || echo REFUSED`)).toContain('REFUSED');
    expect(sh('/usr/bin/git status --short >/dev/null && echo GIT-OK')).toContain('GIT-OK');
    expect(sh('echo x > new.txt 2>/dev/null && echo WROTE || echo REFUSED')).toContain('REFUSED');
  });

  const srt = which('srt');
  (srt ? it : it.skip)("Claude Code's sandbox settings refuse both sockets (sandbox-runtime, model-free)", () => {
    const sandbox = (runSettings(start) as { sandbox: { network: Record<string, unknown>; filesystem: Record<string, unknown> } }).sandbox;
    const settings = path.join(root, 'srt-settings.json');
    fs.writeFileSync(settings, JSON.stringify({
      network: { allowedDomains: sandbox.network.allowedDomains ?? [], deniedDomains: [] },
      filesystem: { denyRead: sandbox.filesystem.denyRead ?? [], allowWrite: [folder, ...((sandbox.filesystem.allowWrite as string[]) ?? [])], denyWrite: [] },
    }));
    const run = spawnSync(srt!, ['--settings', settings, '-c', `${PYTHON} -I probe.py ${sockets.join(' ')}`], { cwd: folder, encoding: 'utf8', timeout: 60_000 });
    expect(run.stdout).toContain('PROBE DONE');
    expect(results(run.stdout, sockets)).toEqual(Object.fromEntries(sockets.map((s) => [s, 'EPERM'])));
  });

  const claude = process.env.RUN_REAL_CLI === '1' ? which('claude') : null;
  (claude ? it : it.skip)('Claude Code itself, non-interactive with the adapter\'s real flags, refuses both sockets (RUN_REAL_CLI=1)', () => {
    const args = createClaudeCodeAdapter({ isPackaged: false }).args({ ...start, model: 'haiku' });
    // The environment the adapter gives the CLI (cliEnv): PATH and the system basics, nothing of the app's.
    const env = Object.fromEntries(['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG'].filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]!]));
    const run = spawnSync(claude!, args, { cwd: folder, encoding: 'utf8', timeout: 240_000, env });
    const text = run.stdout.split('\n').filter((line) => line.includes('tool_result')).join('\n');
    if (!text) console.log(run.status, run.stdout.split('\n').slice(-3).join('\n').slice(0, 1500), run.stderr.slice(0, 800));
    for (const socket of sockets) expect(text).toContain(`${socket} EPERM`);
    expect(text).not.toContain('CONNECTED');
  }, 300_000);
});
