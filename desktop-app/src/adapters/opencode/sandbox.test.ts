import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { CREDENTIAL_PATHS, credentialPaths as savedCredentials, PERSONAL_PATHS } from '../commandRules';
import { appProfiles, clientProfile, credentialPaths, gitPaths, inside, linksOutside, openCodeProfile, ProfileOptions, RUN_WRITABLE, SANDBOX_EXEC, SYSTEM_SERVICES, protectedWorkspaceRegexes } from './sandbox';

const HOME = '/Users/someone';
const CACHE = '/Users/someone/Library/Caches/Unbiase Code/commands';
const options = (more: Partial<ProfileOptions> = {}): ProfileOptions =>
  ({ folder: '/Users/someone/repo', runDir: '/tmp/unbiase-opencode-x', home: HOME, proxyPort: 41001, serverPort: 41002, commandCache: CACHE, ...more });

describe("OpenCode's sandbox: the profile", () => {
  const profile = openCodeProfile(options({ socketDirs: ['/tmp/unbiase-mcp-y'] }));

  it("lets OpenCode write only in the folder, its run's data, state, temporary and cache folders, and the commands' cache", () => {
    const writable = /\(deny file-write\*\s+\(require-not \(require-any([\s\S]*?)\)\)\)/.exec(profile)![1];
    const roots = [...writable.matchAll(/\(subpath "([^"]+)"\)/g)].map((m) => m[1]);
    expect(roots).toEqual(['/Users/someone/repo', ...RUN_WRITABLE.map((name) => `/tmp/unbiase-opencode-x/${name}`), CACHE]);
    // Not its config, the agent's note or the profiles, which sit at the top of the run folder.
    expect(RUN_WRITABLE).toEqual(['data', 'state', 'tmp', 'cache']);
  });

  it("denies reading saved credentials, the app's list for every CLI (OpenCode's own sign-ins and server password included) plus PyPI's token, and the app's own profiles", () => {
    expect(credentialPaths(HOME)).toEqual([...new Set([...savedCredentials(HOME), path.join(HOME, '.pypirc')])]);
    expect(profile).toContain('(regex #"^/Users/someone/\\.[^/]*_history$")');
    expect(CREDENTIAL_PATHS).toEqual(expect.arrayContaining(['Library/Keychains', '.npmrc', '.git-credentials', '.local/share/opencode', '.local/state/opencode', '.config/opencode']));
    for (const target of credentialPaths(HOME)) expect(profile).toContain(`(subpath "${target}")`);
    expect(profile).toContain('(regex #"^/Users/someone/Library/Application Support/Unbiase ")');
    expect(appProfiles('/Users/a.b (c)')).toBe('^/Users/a\\.b \\(c\\)/Library/Application Support/Unbiase ');
  });

  it("denies reading our app's profiles, every folder whose name starts with theirs (UA-234)", () => {
    expect(profile).toContain('(regex #"^/Users/someone/Library/Application Support/Unbiase ")');
    // The path is matched literally: a character that means something in a pattern is escaped.
    const odd = openCodeProfile(options({ folder: '/Users/a.b+c/repo', runDir: '/tmp/r', home: '/Users/a.b+c' }));
    expect(odd).toContain(String.raw`(regex #"^/Users/a\.b\+c/Library/Application Support/Unbiase ")`);
  });

  it("denies reading the person's own folders, and opens none of them for a folder elsewhere", () => {
    for (const name of PERSONAL_PATHS) expect(profile).toContain(`(subpath "${path.join(HOME, name)}")`);
    expect(profile).not.toContain('(allow file-read*');
  });

  it('reads a folder inside a personal folder again, after denying the personal folders', () => {
    const inDocuments = openCodeProfile(options({ folder: '/Users/someone/Documents/site', runDir: '/tmp/r' }));
    const deny = inDocuments.indexOf('(subpath "/Users/someone/Documents")');
    const allow = inDocuments.indexOf('(allow file-read*\n  (subpath "/Users/someone/Documents/site"))');
    expect(deny).toBeGreaterThan(-1);
    expect(allow).toBeGreaterThan(deny);
  });

  it('denies outright the places links in the folder point to outside it', () => {
    const linked = openCodeProfile(options({ runDir: '/tmp/r', linkedOutside: ['/Users/someone/notes.md', '/srv/shared'] }));
    expect(linked).toContain('(deny file-read* file-write*\n  (subpath "/Users/someone/notes.md")\n  (subpath "/srv/shared"))');
    expect(profile).not.toContain('file-read* file-write*');
  });

  it("lets OpenCode write nothing in the folder's .git, by its path and its real path (UA-226)", () => {
    expect(profile).toContain('(deny file-write*\n  (subpath "/Users/someone/repo/.git")\n  (regex #"^/Users/someone/repo(/.*)?/\\.[gG][iI][tT](/|$)")');
    // The other protected folders and files, in any case and at any depth (UA-689, UA-711).
    expect(protectedWorkspaceRegexes('/Users/someone/repo')).toEqual(expect.arrayContaining([
      '^/Users/someone/repo(/.*)?/\\.[cC][lL][aA][uU][dD][eE](/|$)', '^/Users/someone/repo(/.*)?/\\.[gG][iI][tT][hH][uU][bB]/[wW][oO][rR][kK][fF][lL][oO][wW][sS](/|$)',
      '^/Users/someone/repo(/.*)?/\\.[nN][pP][mM][rR][cC]$',
    ]));
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-git-')));
    try {
      fs.mkdirSync(path.join(root, 'repo'));
      fs.symlinkSync(path.join(root, 'repo'), path.join(root, 'link'));
      expect(gitPaths(path.join(root, 'link'))).toEqual([path.join(root, 'link', '.git'), path.join(root, 'repo', '.git')]);
      // A .git file points at the repo's data: that is denied too.
      fs.writeFileSync(path.join(root, 'repo', '.git'), 'gitdir: data/git\n');
      expect(gitPaths(path.join(root, 'repo'))).toEqual([path.join(root, 'repo', '.git'), path.join(root, 'repo', 'data', 'git')]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("connects only to our proxy and the run's sockets, and listens only on the server's port (UA-215)", () => {
    expect(profile).toContain('(deny network-outbound)\n(allow network-outbound\n  (remote ip "localhost:41001")\n'
      + '  (remote unix-socket (subpath "/tmp/unbiase-opencode-x"))\n  (remote unix-socket (subpath "/tmp/unbiase-mcp-y")))');
    expect(profile).toContain('(deny network-bind)\n(allow network-bind\n  (local ip "localhost:41002")\n  (local unix-socket (subpath "/tmp/unbiase-opencode-x")))');
    expect(profile).not.toContain('localhost:*');
  });

  it("hides every other process's startup environment, with the one pair of rules that does (UA-233)", () => {
    expect(profile.endsWith('(deny process-info-pidinfo (target others))\n(deny sysctl-read (sysctl-name-prefix "kern.procargs"))\n')).toBe(true);
    expect(clientProfile({ clientDir: '/tmp/c', home: HOME, serverPort: 1 })).not.toContain('kern.procargs');
  });

  it('lets OpenCode reach no other process, app or system service but the few it needs', () => {
    for (const rule of ['(deny signal)\n(allow signal (target same-sandbox))', '(deny process-info*)\n(allow process-info* (target same-sandbox))',
      '(deny user-preference-write)', '(deny appleevent-send)', '(deny lsopen)', '(deny mach-lookup)\n(allow mach-lookup']) expect(profile).toContain(rule);
    for (const service of ['com.apple.SecurityServer', 'com.apple.securityd.xpc', 'com.apple.pasteboard.1', 'com.apple.metadata.mds', 'com.apple.coreservices.launchservicesd', 'com.apple.coreservices.appleevents']) {
      expect(SYSTEM_SERVICES).not.toContain(service);
    }
  });

  it("lets the client write only its folder and connect only to the server's port", () => {
    const client = clientProfile({ clientDir: '/tmp/unbiase-opencode-x/client', home: HOME, serverPort: 41002 });
    const writable = /\(deny file-write\*\s+\(require-not \(require-any([\s\S]*?)\)\)\)/.exec(client)![1];
    expect([...writable.matchAll(/\(subpath "([^"]+)"\)/g)].map((m) => m[1])).toEqual(['/tmp/unbiase-opencode-x/client']);
    expect(client).toContain('(deny network-outbound)\n(allow network-outbound (remote ip "localhost:41002"))\n(deny network-bind)');
    expect(client).toContain(`(subpath "${HOME}/.ssh")`);
    expect(client).toContain('(deny mach-lookup)');
  });
});

describe('links out of the folder', () => {
  let root: string;
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-links-')));
    const repo = path.join(root, 'repo');
    fs.mkdirSync(path.join(repo, 'src', 'nested'), { recursive: true });
    fs.mkdirSync(path.join(repo, '.git'));
    fs.mkdirSync(path.join(root, 'shared'));
    fs.writeFileSync(path.join(root, 'secret.txt'), 'x');
    fs.writeFileSync(path.join(repo, 'src', 'a.ts'), 'x');
    fs.symlinkSync(path.join(root, 'secret.txt'), path.join(repo, 'secret-link.txt'));
    fs.symlinkSync('../../../shared', path.join(repo, 'src', 'nested', 'shared'));
    fs.symlinkSync(path.join(root, 'not-there-yet.txt'), path.join(repo, 'dangling.txt'));
    fs.symlinkSync('a.ts', path.join(repo, 'src', 'b.ts'));
    fs.symlinkSync(path.join(root, 'secret.txt'), path.join(repo, '.git', 'skipped'));
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  it('lists where they point, resolved, a link to nothing included; links inside the folder and in .git are left out', async () => {
    expect(await linksOutside(path.join(root, 'repo'))).toEqual([path.join(root, 'not-there-yet.txt'), path.join(root, 'secret.txt'), path.join(root, 'shared')]);
  });

  it('knows a folder from what is around it', () => {
    expect(inside('/a/b/c', '/a/b')).toBe(true);
    expect(inside('/a/b', '/a/b')).toBe(true);
    expect(inside('/a/bc', '/a/b')).toBe(false);
    expect(inside('/a', '/a/b')).toBe(false);
  });
});

/** The sandbox for real: macOS's sandbox-exec, with a home folder of decoys. */
(fs.existsSync(SANDBOX_EXEC) ? describe : describe.skip)("OpenCode's sandbox, for real", () => {
  let root: string;
  let home: string;
  let folder: string;
  let runDir: string;
  let profile: string;
  let commandCache: string;
  let base: Omit<ProfileOptions, 'folder' | 'runDir' | 'home' | 'linkedOutside'>;
  // Stand-ins: our proxy, the server's port, another service on this Mac, and a local socket outside the run.
  const listeners: net.Server[] = [];
  let proxyPort: number;
  let serverPort: number;
  let otherPort: number;
  let outsideSocket: string;
  const listen = (server: net.Server, where?: string) => new Promise<number>((resolve) => {
    listeners.push(server);
    if (where) server.listen(where, () => resolve(0));
    else server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port));
  });
  beforeAll(async () => {
    // Short paths: a socket's path must fit in 104 bytes.
    root = fs.realpathSync(fs.mkdtempSync(path.join('/tmp', 'oc-sb-')));
    home = path.join(root, 'home');
    folder = path.join(root, 'repo');
    runDir = path.join(root, 'run');
    commandCache = path.join(home, 'Library', 'Caches', 'Unbiase Code', 'commands');
    for (const dir of [home, folder, runDir, commandCache, ...RUN_WRITABLE.map((name) => path.join(runDir, name)), path.join(runDir, 'config'), path.join(runDir, 'client', 'tmp'),
      path.join(home, '.kube'), path.join(home, 'outside'), path.join(home, 'Library', 'Application Support', 'Unbiase Code E2E')]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(home, 'Library', 'Application Support', 'Unbiase Code E2E', 'session'), 'decoy session\n');
    proxyPort = await listen(net.createServer((socket) => socket.end('proxy\n')));
    otherPort = await listen(http.createServer((_request, response) => response.end('other service\n')));
    serverPort = await new Promise<number>((resolve) => { const probe = net.createServer().listen(0, '127.0.0.1', () => { const { port } = probe.address() as net.AddressInfo; probe.close(() => resolve(port)); }); });
    outsideSocket = path.join(root, 'out.sock');
    await listen(net.createServer((socket) => socket.end('outside socket\n')), outsideSocket);
    base = { proxyPort, serverPort, commandCache };
    fs.writeFileSync(path.join(home, '.kube', 'config'), 'decoy: not a credential\n');
    fs.writeFileSync(path.join(home, 'outside', 'target.md'), 'original\n');
    // A repo can carry links that point out of it.
    fs.symlinkSync(path.join(home, 'outside', 'target.md'), path.join(folder, 'notes.md'));
    fs.symlinkSync(path.join(home, '.kube', 'config'), path.join(folder, 'kube.txt'));
    fs.writeFileSync(path.join(home, 'outside', 'private.txt'), 'private\n');
    fs.symlinkSync(path.join(home, 'outside', 'private.txt'), path.join(folder, 'private.txt'));
    profile = path.join(runDir, 'opencode.sb');
    fs.writeFileSync(profile, openCodeProfile({ folder, runDir, home, ...base }));
  });

  it('reads nothing through a link that points out of the folder, once the run knows of it', async () => {
    const linkedOutside = await linksOutside(folder);
    expect(linkedOutside).toEqual(expect.arrayContaining([path.join(home, 'outside', 'private.txt'), path.join(home, 'outside', 'target.md')]));
    const strict = path.join(runDir, 'strict.sb');
    fs.writeFileSync(strict, openCodeProfile({ folder, runDir, home, linkedOutside, ...base }));
    const read = spawnSync(SANDBOX_EXEC, ['-f', strict, process.execPath, '-e', "process.stdout.write(require('fs').readFileSync('private.txt', 'utf8'))"], { cwd: folder, encoding: 'utf8' });
    expect(read.status).not.toBe(0);
    expect(read.stdout).not.toContain('private');
    // The file in the folder still reads.
    fs.writeFileSync(path.join(folder, 'own.txt'), 'mine');
    expect(spawnSync(SANDBOX_EXEC, ['-f', strict, process.execPath, '-e', "process.stdout.write(require('fs').readFileSync('own.txt', 'utf8'))"], { cwd: folder, encoding: 'utf8' }).stdout).toBe('mine');
  });
  afterAll(async () => {
    await Promise.all(listeners.map((server) => new Promise((resolve) => server.close(resolve))));
    fs.rmSync(root, { recursive: true, force: true });
  });

  const inSandbox = (script: string) => spawnSync(SANDBOX_EXEC, ['-f', profile, process.execPath, '-e', script], { cwd: folder, encoding: 'utf8' });

  /** Node in the sandbox, run to its end: what it printed. */
  const node = (sandbox: string, script: string) => new Promise<{ out: string; code: number | null }>((resolve) => {
    const child = spawn(SANDBOX_EXEC, ['-f', sandbox, process.execPath, '-e', script], { cwd: folder });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('exit', (code) => resolve({ out, code }));
  });
  const connectTo = (target: number | string) => `const s = require('net').connect(...${JSON.stringify(typeof target === 'number' ? [target, '127.0.0.1'] : [target])});
    s.on('data', (d) => { process.stdout.write('GOT ' + d); s.destroy(); }); s.on('error', (e) => process.stdout.write('ERR ' + e.code));`;

  it("writes in the folder, its run's data, state, temporary and cache folders and the commands' cache, nowhere else", () => {
    const writes = [path.join(folder, 'inside.txt'), ...RUN_WRITABLE.map((name) => path.join(runDir, name, 'ok.txt')), path.join(commandCache, 'ok.txt')];
    const ok = inSandbox(writes.map((target) => `require('fs').writeFileSync(${JSON.stringify(target)}, 'ok');`).join(''));
    expect(ok.status).toBe(0);
    // Not the run's config, the agent's note or the profiles.
    for (const target of [path.join(runDir, 'config', 'agent.md'), path.join(runDir, 'level.md'), profile]) {
      expect(inSandbox(`require('fs').writeFileSync(${JSON.stringify(target)}, 'no')`).status).not.toBe(0);
    }
    const outside = inSandbox(`require('fs').writeFileSync(${JSON.stringify(path.join(home, 'outside', 'written.txt'))}, 'no')`);
    expect(outside.status).not.toBe(0);
    expect(outside.stderr).toMatch(/EPERM|operation not permitted/i);
    expect(fs.existsSync(path.join(home, 'outside', 'written.txt'))).toBe(false);
  });

  it("writes nothing in the folder's .git: no config, no hook, no rename, no new .git (UA-226)", () => {
    const fsCall = (call: string) => inSandbox(`require('fs').${call}`);
    // No .git yet: one can't be made.
    expect(fsCall("mkdirSync('.git')").status).not.toBe(0);
    expect(fs.existsSync(path.join(folder, '.git'))).toBe(false);
    fs.mkdirSync(path.join(folder, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(folder, '.git', 'config'), '[core]\n\tbare = false\n');
    for (const call of [
      "appendFileSync('.git/config', '[core]\\n\\tfsmonitor = touch /tmp/owned\\n')",
      "writeFileSync('.git/hooks/post-index-change', '#!/bin/sh\\n', { mode: 0o755 })",
      "renameSync('.git', 'git-moved')",
      "rmSync('.git/config')",
      "writeFileSync('.git/config.worktree', '')",
    ]) {
      const result = fsCall(call);
      expect({ call, status: result.status, error: /EPERM|operation not permitted/i.test(result.stderr) }).toEqual({ call, status: 1, error: true });
    }
    expect(fs.readFileSync(path.join(folder, '.git', 'config'), 'utf8')).toBe('[core]\n\tbare = false\n');
    expect(fs.readdirSync(path.join(folder, '.git', 'hooks'))).toEqual([]);
    // It still reads it, and writes the rest of the folder.
    expect(fsCall("readFileSync('.git/config', 'utf8')").status).toBe(0);
    expect(fsCall("writeFileSync('next-to-git.txt', 'ok')").status).toBe(0);
  });

  it("writes none of the folder's other protected folders and files, at any depth and in any case, and nothing in the app's data folders (UA-681, UA-689)", () => {
    const fsCall = (call: string) => inSandbox(`require('fs').${call}`);
    for (const call of [
      "mkdirSync('.claude')", "mkdirSync('.Claude')", "writeFileSync('.mcp.json', '{}')", "writeFileSync('.NPMRC', '')", "mkdirSync('sub/.husky', { recursive: true })",
      "mkdirSync('.github/workflows', { recursive: true })", "writeFileSync('.envrc', 'export X=1')", "writeFileSync('.yarnrc.yml', '')", "writeFileSync('.pre-commit-config.yaml', '')",
      "mkdirSync('.vscode')", "mkdirSync('.codex')", "mkdirSync('.cursor')", "mkdirSync('.githooks')",
      "mkdirSync('.github/actions', { recursive: true })", "writeFileSync('opencode.json', '{}')", "mkdirSync('pkg/.opencode', { recursive: true })", "mkdirSync('.idea')",
      "writeFileSync('mise.toml', '')", "mkdirSync('web', { recursive: true }); require('fs').writeFileSync('web/.mise.toml', '')", "mkdirSync('.devcontainer')", "mkdirSync('.Zed')",
    ]) {
      const result = fsCall(call);
      expect({ call, status: result.status, error: /EPERM|operation not permitted/i.test(result.stderr) }).toEqual({ call, status: 1, error: true });
    }
    expect(fsCall("mkdirSync('.github', { recursive: true }); require('fs').writeFileSync('.github/CODEOWNERS', '* @x')").status).toBe(0);
    const appData = path.join(root, 'app-data');
    fs.mkdirSync(appData, { recursive: true });
    fs.writeFileSync(path.join(appData, 'coding-levels.json'), '{}');
    const guarded = path.join(runDir, 'guarded.sb');
    fs.writeFileSync(guarded, openCodeProfile({ folder: appData.replace(/app-data$/, 'repo'), runDir, home, ...base, appDirs: [appData] }));
    const read = spawnSync(SANDBOX_EXEC, ['-f', guarded, process.execPath, '-e', `process.stdout.write(require('fs').readFileSync(${JSON.stringify(path.join(appData, 'coding-levels.json'))}, 'utf8'))`], { cwd: folder, encoding: 'utf8' });
    expect(read.status).not.toBe(0);
    expect(read.stdout).toBe('');
  });

  it("reads no shell or REPL history in the home folder, nor a cloud CLI's sign-in (round 3)", () => {
    fs.mkdirSync(path.join(home, '.config', 'gcloud'), { recursive: true });
    for (const file of ['.zsh_history', '.some_tool_history', '.config/gcloud/credentials.db', '.pypirc']) fs.writeFileSync(path.join(home, file), `decoy ${file}\n`);
    fs.writeFileSync(path.join(home, 'history-notes.md'), 'readable\n');
    fs.writeFileSync(profile, openCodeProfile({ folder, runDir, home, ...base }));
    for (const file of ['.zsh_history', '.some_tool_history', '.config/gcloud/credentials.db', '.pypirc']) {
      const read = inSandbox(`process.stdout.write(require('fs').readFileSync(${JSON.stringify(path.join(home, file))}, 'utf8'))`);
      expect({ file, out: read.stdout, failed: read.status !== 0 }).toEqual({ file, out: '', failed: true });
    }
    expect(inSandbox(`process.stdout.write(require('fs').readFileSync(${JSON.stringify(path.join(home, 'history-notes.md'))}, 'utf8'))`).stdout).toBe('readable\n');
  });

  it('connects only to our proxy: not to another service on this Mac, nor a local socket outside the run (UA-215)', async () => {
    expect((await node(profile, connectTo(proxyPort))).out).toBe('GOT proxy\n');
    expect((await node(profile, connectTo(otherPort))).out).toMatch(/^ERR (EPERM|EACCES)/);
    expect((await node(profile, connectTo(outsideSocket))).out).toMatch(/^ERR (EPERM|EACCES)/);
    const socket = path.join(runDir, 'tmp', 's.sock');
    const inRun = `require('net').createServer((c) => c.end('run socket\\n')).listen(${JSON.stringify(socket)}, function () { const srv = this; ${connectTo(socket)} s.on('close', () => srv.close()); });`;
    expect((await node(profile, inRun)).out).toBe('GOT run socket\n');
  });

  it("listens only on the server's port", async () => {
    const listenOn = (port: number) => `require('net').createServer().on('error', (e) => process.stdout.write('ERR ' + e.code)).listen(${port}, '127.0.0.1', function () { process.stdout.write('LISTENING'); this.close(); });`;
    expect((await node(profile, listenOn(serverPort))).out).toBe('LISTENING');
    expect((await node(profile, listenOn(0))).out).toMatch(/^ERR (EPERM|EACCES)/);
  });

  it("can't signal a process outside the sandbox, nor read the app's own profiles", async () => {
    const outside = spawn('/bin/sleep', ['30']);
    try {
      expect((await node(profile, `try { process.kill(${outside.pid}, 0); process.stdout.write('ALIVE'); } catch (e) { process.stdout.write('ERR ' + e.code); }`)).out).toBe('ERR EPERM');
    } finally {
      outside.kill();
    }
    const session = path.join(home, 'Library', 'Application Support', 'Unbiase Code E2E', 'session');
    expect(inSandbox(`process.stdout.write(require('fs').readFileSync(${JSON.stringify(session)}, 'utf8'))`).stdout).not.toContain('decoy');
  });

  /** Reads a process's startup environment (KERN_PROCARGS2) and says whether a variable is in it. */
  const READ_ENVIRONMENT = `import ctypes, sys
libc = ctypes.CDLL(None, use_errno=True)
pid, name = int(sys.argv[1]), sys.argv[2].encode()
mib = (ctypes.c_int * 3)(1, 49, pid); size = ctypes.c_size_t(262144); buf = ctypes.create_string_buffer(262144)
if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0: print("denied")
else: print("has " + sys.argv[2] if name + b"=" in buf.raw[:size.value] else "read, without it")`;
  const python = '/usr/bin/python3';

  (fs.existsSync(python) ? it : it.skip)("reads no other process's startup environment: not another program's, nor one in the sandbox, OpenCode's server holding its password (UA-233)", async () => {
    // Another program of the person's, outside the sandbox, with a secret in its environment.
    const outside = spawn(python, ['-I', '-c', 'import time; time.sleep(30)'], { env: { PATH: '/usr/bin:/bin', UA233_SECRET: 'decoy' } });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const read = (pid: number) => spawnSync(SANDBOX_EXEC, ['-f', profile, python, '-I', '-c', READ_ENVIRONMENT, String(pid), 'UA233_SECRET'], { cwd: folder, encoding: 'utf8' }).stdout.trim();
      expect(read(outside.pid!)).toBe('denied');
      // Outside the sandbox, the same read works: the rules are what stop it.
      expect(spawnSync(python, ['-I', '-c', READ_ENVIRONMENT, String(outside.pid), 'UA233_SECRET'], { encoding: 'utf8' }).stdout.trim()).toBe('has UA233_SECRET');
      // In the sandbox, as OpenCode's server and a command it starts: the server holds a password in
      // its startup environment, and runs each command in a terminal session of its own.
      const asServer = `import os, subprocess, sys
read = lambda: subprocess.run([sys.executable, "-I", "-c", os.environ["READ"], str(os.getpid()), "UA233_SECRET"], capture_output=True, text=True, start_new_session=True).stdout.strip()
print(read())`;
      expect(spawnSync(SANDBOX_EXEC, ['-f', profile, python, '-I', '-c', asServer], { cwd: folder, encoding: 'utf8', env: { ...process.env, UA233_SECRET: 'password', READ: READ_ENVIRONMENT } }).stdout.trim()).toBe('denied');
    } finally {
      outside.kill();
    }
  });

  it('still runs node, git, python and a child it can stop; ps is the one that no longer starts', () => {
    const run = (command: string) => spawnSync(SANDBOX_EXEC, ['-f', profile, '/bin/sh', '-c', command], { cwd: folder, encoding: 'utf8' });
    expect(run(`"${process.execPath}" -e 'console.log(process.version)'`).stdout.trim()).toBe(process.version);
    expect(run('git --version').stdout).toMatch(/^git version/);
    expect(run('/usr/bin/python3 -I -c "import multiprocessing as m; p = m.Pool(2); print(sum(p.map(abs, [-1, -2]))); p.close()"').stdout.trim()).toBe('3');
    expect(run('sleep 30 & kill $! && echo stopped').stdout.trim()).toBe('stopped');
    expect(run('/bin/ps -p $$').stderr).toMatch(/Operation not permitted/);
  });

  it("the client: connects only to the server's port, and writes only its own folder", async () => {
    const client = path.join(runDir, 'client.sb');
    fs.writeFileSync(client, clientProfile({ clientDir: path.join(runDir, 'client'), home, serverPort: proxyPort }));
    expect((await node(client, connectTo(proxyPort))).out).toBe('GOT proxy\n');
    expect((await node(client, connectTo(otherPort))).out).toMatch(/^ERR (EPERM|EACCES)/);
    expect((await node(client, `require('fs').writeFileSync(${JSON.stringify(path.join(runDir, 'client', 'tmp', 'x'))}, 'ok'); process.stdout.write('OK')`)).out).toBe('OK');
    expect((await node(client, "require('fs').writeFileSync('from-client.txt', 'no')")).code).not.toBe(0);
    expect(fs.existsSync(path.join(folder, 'from-client.txt'))).toBe(false);
  });

  it('writes nothing through a link in the folder that points out of it', () => {
    const through = inSandbox("require('fs').appendFileSync('notes.md', 'owned\\n')");
    expect(through.status).not.toBe(0);
    expect(fs.readFileSync(path.join(home, 'outside', 'target.md'), 'utf8')).toBe('original\n');
  });

  it("reads no personal folder, and a workspace inside one reads, writes and stays shut to the rest", async () => {
    const documents = path.join(home, 'Documents');
    const site = path.join(documents, 'site');
    fs.mkdirSync(site, { recursive: true });
    fs.writeFileSync(path.join(documents, 'decoy.txt'), 'personal decoy\n');
    fs.writeFileSync(path.join(site, 'README.md'), '# site\n');
    fs.symlinkSync(path.join(documents, 'decoy.txt'), path.join(site, 'decoy-link.txt'));
    const siteProfile = path.join(runDir, 'site.sb');
    fs.writeFileSync(siteProfile, openCodeProfile({ folder: site, runDir, home, linkedOutside: await linksOutside(site), ...base }));
    const run = (script: string) => spawnSync(SANDBOX_EXEC, ['-f', siteProfile, process.execPath, '-e', script], { cwd: site, encoding: 'utf8' });
    for (const target of [path.join(documents, 'decoy.txt'), 'decoy-link.txt']) {
      const read = run(`process.stdout.write(require('fs').readFileSync(${JSON.stringify(target)}, 'utf8'))`);
      expect(read.status).not.toBe(0);
      expect(read.stdout).not.toContain('decoy');
    }
    expect(run(`require('fs').readdirSync(${JSON.stringify(documents)})`).status).not.toBe(0);
    expect(run("process.stdout.write(require('fs').readFileSync('README.md', 'utf8'))").stdout).toBe('# site\n');
    expect(run("require('fs').appendFileSync('README.md', 'edited\\n')").status).toBe(0);
    expect(fs.readFileSync(path.join(site, 'README.md'), 'utf8')).toBe('# site\nedited\n');
    // The first profile's folder isn't in a personal folder: the same decoy is denied there too.
    expect(inSandbox(`require('fs').readFileSync(${JSON.stringify(path.join(documents, 'decoy.txt'))})`).status).not.toBe(0);
  });

  it("reads none of our app's profiles, the Keychain's files, other CLIs' sign-ins or npm's tokens, even where a link leads", () => {
    // A home whose path has characters that mean something in a pattern: the profile rule still matches.
    const odd = path.join(root, 'home.v1+(x)');
    const support = path.join(odd, 'Library', 'Application Support');
    const decoys = [
      path.join(support, 'Unbiase Code', 'Local Storage', 'leveldb', 'decoy.log'),
      path.join(support, 'Unbiase Code E2E', 'mcp-secrets.json'),
      path.join(odd, 'Library', 'Keychains', 'login.keychain-db'),
      path.join(odd, '.claude', 'decoy.json'),
      path.join(odd, '.codex', 'auth.json'),
      path.join(odd, '.local', 'state', 'opencode', 'decoy.json'),
      path.join(odd, '.git-credentials'),
      path.join(odd, '.npmrcs', 'work'),
    ];
    for (const decoy of [...decoys, path.join(support, 'Other App', 'settings.json')]) {
      fs.mkdirSync(path.dirname(decoy), { recursive: true });
      fs.writeFileSync(decoy, 'decoy\n');
    }
    fs.symlinkSync(path.join(odd, '.npmrcs', 'work'), path.join(odd, '.npmrc'));
    const oddRun = path.join(root, 'odd-run');
    fs.mkdirSync(oddRun);
    const oddProfile = path.join(oddRun, 'odd.sb');
    fs.writeFileSync(oddProfile, openCodeProfile({ folder, runDir: oddRun, home: odd, ...base }));
    const run = (script: string) => spawnSync(SANDBOX_EXEC, ['-f', oddProfile, process.execPath, '-e', script], { cwd: folder, encoding: 'utf8' });
    for (const target of [...decoys, path.join(odd, '.npmrc')]) {
      const read = run(`process.stdout.write(require('fs').readFileSync(${JSON.stringify(target)}, 'utf8'))`);
      expect({ target, status: read.status, out: read.stdout }).toEqual({ target, status: 1, out: '' });
    }
    expect(run(`require('fs').readdirSync(${JSON.stringify(path.join(support, 'Unbiase Code E2E'))})`).status).not.toBe(0);
    // Other apps' folders, and the folder of profiles itself, stay readable.
    expect(run(`process.stdout.write(require('fs').readFileSync(${JSON.stringify(path.join(support, 'Other App', 'settings.json'))}, 'utf8'))`).stdout).toBe('decoy\n');
    expect(run(`process.stdout.write(String(require('fs').readdirSync(${JSON.stringify(support)}).length))`).stdout).toBe('3');
  });

  it("reads no saved credential, not even through a link in the folder", () => {
    for (const target of [path.join(home, '.kube', 'config'), 'kube.txt']) {
      const read = inSandbox(`process.stdout.write(require('fs').readFileSync(${JSON.stringify(target)}, 'utf8'))`);
      expect(read.status).not.toBe(0);
      expect(read.stdout).not.toContain('decoy');
    }
  });
});
