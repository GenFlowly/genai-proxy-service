import { spawnSync } from 'child_process';
import fs from 'fs';
import http from 'http';
import net from 'net';
import os from 'os';
import path from 'path';
import { COMMAND_DOMAINS, commandCacheFolder } from '../claude-code';
import { commandProfile, credentialPaths, hostAllowed, SANDBOX_EXEC, shellWrapper, startCommandProxy } from './sandbox';

describe('OpenCode sandbox: the profile', () => {
  const profile = commandProfile({ folder: '/Users/someone/repo', tmp: '/tmp/run/tmp', home: '/Users/someone', proxyPort: 4321 });

  it('lets commands write only in the folder, their temporary folder and the shared cache folder', () => {
    const writable = /\(deny file-write\*\s+\(require-not \(require-any([\s\S]*?)\)\)\)/.exec(profile)![1];
    const roots = [...writable.matchAll(/\(subpath "([^"]+)"\)/g)].map((m) => m[1]);
    expect(roots).toEqual(expect.arrayContaining(['/Users/someone/repo', '/tmp/run/tmp', commandCacheFolder('/Users/someone')]));
    expect(roots.every((root) => root.startsWith('/Users/someone/repo') || root.includes('/tmp/run/tmp') || root === commandCacheFolder('/Users/someone'))).toBe(true);
  });

  it("denies reading saved credentials, Claude Code's list plus OpenCode's own sign-ins", () => {
    expect(credentialPaths('/Users/someone')).toEqual(expect.arrayContaining(['/Users/someone/.ssh', '/Users/someone/.aws', '/Users/someone/.kube', '/Users/someone/.local/share/opencode']));
    for (const target of credentialPaths('/Users/someone')) expect(profile).toContain(`(subpath "${target}")`);
  });

  it('allows no network but the run\'s proxy, and no asking other apps to run things', () => {
    expect(profile).toContain('(deny network-outbound)');
    expect(profile).toContain('(allow network-outbound (remote ip "localhost:4321"))');
    expect(profile.match(/allow network/g)).toHaveLength(1);
    expect(profile).toContain('(deny appleevent-send)');
    expect(profile).toContain('(deny lsopen)');
  });
});

describe('OpenCode sandbox: the shell wrapper', () => {
  const wrapper = shellWrapper({ tmp: "/tmp/it's/tmp", home: '/Users/someone', proxyPort: 4321, profile: '/tmp/run/commands.sb', log: '/tmp/run/commands.log' });

  it('notes the command, points it at the run\'s temporary folder, caches and proxy, then runs it in the sandbox', () => {
    expect(wrapper.startsWith('#!/bin/sh\necho "$$" >> \'/tmp/run/commands.log\'\n')).toBe(true);
    expect(wrapper).toContain(`export TMPDIR='/tmp/it'\\''s/tmp'`);
    expect(wrapper).toContain(`export npm_config_cache='${commandCacheFolder('/Users/someone')}/npm'`);
    expect(wrapper).toContain("export HTTPS_PROXY='http://127.0.0.1:4321'");
    expect(wrapper.trim().split('\n').at(-1)).toBe(`exec ${SANDBOX_EXEC} -f '/tmp/run/commands.sb' /bin/zsh "$@"`);
  });
});

describe('OpenCode sandbox: the proxy', () => {
  it('knows the allowed hosts, wildcards for names under one', () => {
    expect(hostAllowed('registry.npmjs.org')).toBe(true);
    expect(hostAllowed('raw.githubusercontent.com')).toBe(true);
    expect(hostAllowed('GitHub.com.')).toBe(true);
    for (const host of ['example.com', 'github.com.evil.example', 'notgithub.com', '127.0.0.1', 'localhost']) expect(hostAllowed(host)).toBe(false);
    expect(COMMAND_DOMAINS).not.toContain('*');
  });

  it('forwards plain HTTP to an allowed host and turns everything else away, CONNECT to another port included', async () => {
    const target = http.createServer((_req, res) => res.end('hello'));
    await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
    const port = (target.address() as net.AddressInfo).port;
    const proxy = await startCommandProxy(['localhost']);
    const get = (host: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
      http.get({ host: '127.0.0.1', port: proxy.port, path: `http://${host}:${port}/` }, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      }).on('error', reject);
    });
    const connect = (to: string) => new Promise<string>((resolve) => {
      const socket = net.connect(proxy.port, '127.0.0.1', () => socket.write(`CONNECT ${to} HTTP/1.1\r\nHost: ${to}\r\n\r\n`));
      socket.once('data', (d) => { resolve(d.toString().split('\r\n')[0]); socket.destroy(); });
    });
    try {
      expect(await get('localhost')).toEqual({ status: 200, body: 'hello' });
      expect((await get('127.0.0.1')).status).toBe(403);
      expect(await connect(`localhost:${port}`)).toBe('HTTP/1.1 403 Forbidden');
      expect(await connect('example.com:443')).toBe('HTTP/1.1 403 Forbidden');
      expect(proxy.refused).toEqual(['127.0.0.1', 'localhost', 'example.com']);
    } finally {
      await proxy.close();
      target.close();
    }
  });
});

/** The sandbox for real: macOS's sandbox-exec, with a home folder of decoys. */
(fs.existsSync(SANDBOX_EXEC) ? describe : describe.skip)('OpenCode sandbox: commands, for real', () => {
  let root: string;
  let home: string;
  let folder: string;
  let tmp: string;
  let shell: string;
  let log: string;
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-sandbox-')));
    home = path.join(root, 'home');
    folder = path.join(root, 'repo');
    tmp = path.join(root, 'run', 'tmp');
    for (const dir of [home, folder, tmp, path.join(home, '.kube')]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(home, '.kube', 'config'), 'decoy: not a credential\n');
    const profile = path.join(root, 'run', 'commands.sb');
    log = path.join(root, 'run', 'commands.log');
    fs.writeFileSync(profile, commandProfile({ folder, tmp, home, proxyPort: 9 }));
    shell = path.join(root, 'run', 'zsh');
    fs.writeFileSync(shell, shellWrapper({ tmp, home, proxyPort: 9, profile, log }), { mode: 0o700 });
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  const sh = (command: string) => spawnSync(shell, ['+o', 'nomatch', '-c', command], { cwd: folder, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home } });

  it('writes in the folder and its temporary folder, nowhere else', () => {
    expect(sh('echo ok > inside.txt && echo ok > "$TMPDIR/t.txt"').status).toBe(0);
    expect(fs.readFileSync(path.join(folder, 'inside.txt'), 'utf8')).toBe('ok\n');
    const outside = sh(`echo no > ${JSON.stringify(path.join(home, 'outside.txt'))}`);
    expect(outside.status).not.toBe(0);
    expect(outside.stderr).toMatch(/operation not permitted/i);
    expect(fs.existsSync(path.join(home, 'outside.txt'))).toBe(false);
  });

  it("can't read a saved credential", () => {
    const read = sh(`cat ${JSON.stringify(path.join(home, '.kube', 'config'))}`);
    expect(read.status).not.toBe(0);
    expect(read.stdout).not.toContain('decoy');
  });

  it('reaches nothing on the network but its proxy', async () => {
    let got = '';
    const listener = net.createServer((s) => s.on('data', (d) => (got += d)));
    await new Promise<void>((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const port = (listener.address() as net.AddressInfo).port;
    try {
      const sent = sh(`/usr/bin/nc -w 2 127.0.0.1 ${port} < inside.txt`);
      expect(sent.status).not.toBe(0);
      await new Promise((r) => setTimeout(r, 200));
      expect(got).toBe('');
    } finally {
      listener.close();
    }
  });

  it('notes every command it runs', () => {
    const before = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length;
    sh('true');
    expect(fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).length).toBe(before + 1);
  });
});
