import { spawn, spawnSync } from 'child_process';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { SANDBOX_EXEC } from '../../src/adapters/opencode/sandbox';
import { sandboxed, sidecarProfile, SidecarProfileOptions } from '../../src/engine/sandbox';

const HOME = '/Users/someone';
const PROFILE_DIR = `${HOME}/Library/Application Support/Unbiase Code`;
const options: SidecarProfileOptions = {
  home: HOME,
  engineRoot: `${PROFILE_DIR}/engine/packages/1.0.0`,
  dataDir: `${PROFILE_DIR}/engine-data`,
  modelsDirs: [`${PROFILE_DIR}/models`, '/Applications/Unbiase Code.app/Contents/Resources/models'],
  socketDir: `${PROFILE_DIR}/engine/s-0123abcd`,
};

describe("the engine sidecar's Seatbelt profile (UA-608)", () => {
  const profile = sidecarProfile(options);

  it('connects to and listens on the launch\'s socket folder only: no TCP, no DNS, no other socket', () => {
    expect(profile).toContain(`(deny network-outbound)\n(allow network-outbound\n  (remote unix-socket (subpath "${options.socketDir}")))`);
    expect(profile).toContain(`(deny network-bind)\n(allow network-bind\n  (local unix-socket (subpath "${options.socketDir}")))`);
    expect(profile).not.toMatch(/remote ip/);
  });

  it('writes only its data folder and the socket folder', () => {
    const writable = /\(deny file-write\*\s+\(require-not \(require-any([\s\S]*?)\)\)\)/.exec(profile)![1];
    expect([...writable.matchAll(/\(subpath "([^"]+)"\)/g)].map((m) => m[1])).toEqual([options.dataDir, options.socketDir]);
  });

  it("denies saved credentials, personal folders and the app's profiles, then reads again only the package, its data, the models and the sockets", () => {
    for (const name of ['Documents', 'Desktop', 'Downloads', '.ssh', 'Library/Keychains']) expect(profile).toContain(`(subpath "${HOME}/${name}")`);
    expect(profile).toContain(`(regex #"^${HOME}/Library/Application Support/Unbiase ")`);
    const deny = profile.indexOf('(regex #"^');
    const allow = profile.indexOf('(allow file-read*');
    expect(allow).toBeGreaterThan(deny);
    const reread = /\(allow file-read\*([\s\S]*?)\)\n\(deny network-outbound/.exec(profile)![1];
    expect([...reread.matchAll(/\(subpath "([^"]+)"\)/g)].map((m) => m[1])).toEqual([options.engineRoot, options.dataDir, ...options.modelsDirs, options.socketDir]);
  });

  it("hides other processes' startup environments (KERN_PROCARGS2) and shuts the sidecar in, as OpenCode's profile does", () => {
    expect(profile.endsWith('(deny process-info-pidinfo (target others))\n(deny sysctl-read (sysctl-name-prefix "kern.procargs"))\n')).toBe(true);
    expect(profile).toContain('(deny mach-lookup)');
    expect(profile).toContain('(deny appleevent-send)');
  });

  it('wraps the launch in sandbox-exec, the profile in argv and nothing else added', () => {
    const spec = sandboxed({ command: '/e/bin/python3.11', args: ['-m', 'hosts.mac'], cwd: '/e', env: { A: '1' } }, options);
    expect(spec).toEqual({ command: SANDBOX_EXEC, args: ['-p', profile, '/e/bin/python3.11', '-m', 'hosts.mac'], cwd: '/e', env: { A: '1' } });
  });
});

(fs.existsSync(SANDBOX_EXEC) ? describe : describe.skip)("the sidecar's profile, for real: the probe", () => {
  let root: string;
  let home: string;
  let live: SidecarProfileOptions;
  let tcp: net.Server;
  let tcpPort: number;
  let outsideSocket: string;
  let outside: net.Server;
  let inside: net.Server;
  let insideSocket: string;

  beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'eng-sb-')));
    home = path.join(root, 'home');
    const profileDir = path.join(home, 'Library', 'Application Support', 'Unbiase Code T');
    live = {
      home,
      engineRoot: path.join(profileDir, 'engine', 'packages', '1.0.0'),
      dataDir: path.join(profileDir, 'engine-data'),
      modelsDirs: [path.join(profileDir, 'models')],
      socketDir: path.join(root, 's'),
    };
    for (const dir of [live.engineRoot, live.dataDir, ...live.modelsDirs, live.socketDir, path.join(home, 'Documents'), path.join(home, '.ssh')]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(home, 'Documents', 'canary.txt'), 'personal');
    fs.writeFileSync(path.join(home, '.ssh', 'id_ed25519'), 'credential');
    fs.writeFileSync(path.join(profileDir, 'secrets.json'), 'vault');
    fs.writeFileSync(path.join(live.engineRoot, 'code.py'), 'engine');
    fs.writeFileSync(path.join(live.modelsDirs[0], 'model.onnx'), 'weights');
    tcp = net.createServer((s) => s.end('tcp-reached'));
    await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', () => resolve()));
    tcpPort = (tcp.address() as net.AddressInfo).port;
    outsideSocket = path.join(root, 'outside.sock');
    outside = net.createServer((s) => s.end('outside-reached'));
    await new Promise<void>((resolve) => outside.listen(outsideSocket, () => resolve()));
    insideSocket = path.join(live.socketDir, 'host.sock');
    inside = net.createServer((s) => s.end('host-reached'));
    await new Promise<void>((resolve) => inside.listen(insideSocket, () => resolve()));
  });

  afterAll(() => {
    tcp.close();
    outside.close();
    inside.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Async, so the servers in this process can answer while the probe runs.
  const node = (script: string) => new Promise<{ stdout: string }>((resolve) => {
    const child = spawn(SANDBOX_EXEC, ['-p', sidecarProfile(live), process.execPath, '-e', script], { cwd: live.engineRoot });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('close', () => resolve({ stdout }));
  });
  const connect = (target: string) => `const s = require('net').connect(${target}); s.on('data', (d) => { console.log('reached ' + d); process.exit(0); }); s.on('error', (e) => { console.log(e.code); process.exit(0); });`;
  const read = (file: string) => `try { require('fs').readFileSync(${JSON.stringify(file)}, 'utf8'); console.log('read'); } catch (e) { console.log(e.code); }`;

  it('cannot open a TCP connection, here or anywhere', async () => {
    expect((await node(connect(`${tcpPort}, '127.0.0.1'`))).stdout.trim()).toBe('EPERM');
    expect((await node(connect("443, '1.1.1.1'"))).stdout.trim()).toBe('EPERM');
  });

  it("reaches the host socket in its launch's folder, and no other Unix socket", async () => {
    expect((await node(connect(JSON.stringify(insideSocket)))).stdout.trim()).toBe('reached host-reached');
    expect((await node(connect(JSON.stringify(outsideSocket)))).stdout.trim()).toBe('EPERM');
  });

  it("cannot read ~/Documents, a credential, or the app's vault beside its own data", async () => {
    expect((await node(read(path.join(home, 'Documents', 'canary.txt')))).stdout.trim()).toBe('EPERM');
    expect((await node(read(path.join(home, '.ssh', 'id_ed25519')))).stdout.trim()).toBe('EPERM');
    expect((await node(read(path.join(home, 'Library', 'Application Support', 'Unbiase Code T', 'secrets.json')))).stdout.trim()).toBe('EPERM');
  });

  it("opens its database by its full path: the folders above it inside the app's profile answer a stat, and still not a listing (UA-647)", async () => {
    const lookup = (file: string) => `try { console.log(require('fs').realpathSync.native(${JSON.stringify(file)}) ? 'resolved' : 'empty'); } catch (e) { console.log(e.code); }`;
    fs.writeFileSync(path.join(live.dataDir, 'engine.sqlite'), '');
    expect((await node(lookup(path.join(live.dataDir, 'engine.sqlite')))).stdout.trim()).toBe('resolved');
    const list = (dir: string) => `try { require('fs').readdirSync(${JSON.stringify(dir)}); console.log('listed'); } catch (e) { console.log(e.code); }`;
    expect((await node(list(path.join(home, 'Library', 'Application Support', 'Unbiase Code T')))).stdout.trim()).toBe('EPERM');
  });

  it('reads the package and the models, and writes only its data folder', async () => {
    expect((await node(read(path.join(live.engineRoot, 'code.py')))).stdout.trim()).toBe('read');
    expect((await node(read(path.join(live.modelsDirs[0], 'model.onnx')))).stdout.trim()).toBe('read');
    const write = (file: string) => `try { require('fs').writeFileSync(${JSON.stringify(file)}, 'x'); console.log('wrote'); } catch (e) { console.log(e.code); }`;
    expect((await node(write(path.join(live.dataDir, 'db.sqlite')))).stdout.trim()).toBe('wrote');
    expect((await node(write(path.join(live.engineRoot, 'planted.pth')))).stdout.trim()).toBe('EPERM');
    expect((await node(write(path.join(home, 'Documents', 'x.txt')))).stdout.trim()).toBe('EPERM');
  });

  const python = '/usr/bin/python3';
  (fs.existsSync(python) ? it : it.skip)("cannot read another process's startup environment (KERN_PROCARGS2)", async () => {
    const READ_ENVIRONMENT = `import ctypes, sys
libc = ctypes.CDLL(None, use_errno=True)
pid, name = int(sys.argv[1]), sys.argv[2].encode()
mib = (ctypes.c_int * 3)(1, 49, pid); size = ctypes.c_size_t(262144); buf = ctypes.create_string_buffer(262144)
if libc.sysctl(mib, 3, buf, ctypes.byref(size), None, 0) != 0: print("denied")
else: print("has " + sys.argv[2] if name + b"=" in buf.raw[:size.value] else "read, without it")`;
    const other = spawn(python, ['-I', '-c', 'import time; time.sleep(30)'], { env: { PATH: '/usr/bin:/bin', UA608_SECRET: 'decoy' } });
    try {
      await new Promise((resolve) => setTimeout(resolve, 300));
      const inSandbox = spawnSync(SANDBOX_EXEC, ['-p', sidecarProfile(live), python, '-I', '-c', READ_ENVIRONMENT, String(other.pid), 'UA608_SECRET'], { cwd: live.engineRoot, encoding: 'utf8' });
      expect(inSandbox.stdout.trim()).toBe('denied');
      expect(spawnSync(python, ['-I', '-c', READ_ENVIRONMENT, String(other.pid), 'UA608_SECRET'], { encoding: 'utf8' }).stdout.trim()).toBe('has UA608_SECRET');
    } finally {
      other.kill();
    }
  });
});
