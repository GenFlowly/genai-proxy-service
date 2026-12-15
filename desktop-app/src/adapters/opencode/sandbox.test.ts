import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { credentialPaths, openCodeCacheFolder, openCodeProfile, SANDBOX_EXEC } from './sandbox';

describe("OpenCode's sandbox: the profile", () => {
  const profile = openCodeProfile({ folder: '/Users/someone/repo', runDir: '/tmp/unbiase-opencode-x', home: '/Users/someone' });

  it('lets OpenCode write only in the folder, its run folder and its cache folder', () => {
    const writable = /\(deny file-write\*\s+\(require-not \(require-any([\s\S]*?)\)\)\)/.exec(profile)![1];
    const roots = [...writable.matchAll(/\(subpath "([^"]+)"\)/g)].map((m) => m[1]);
    expect(roots).toEqual(['/Users/someone/repo', '/tmp/unbiase-opencode-x', openCodeCacheFolder('/Users/someone')]);
    expect(openCodeCacheFolder('/Users/someone')).toBe('/Users/someone/Library/Caches/Unbiase Code/opencode');
  });

  it("denies reading saved credentials, Claude Code's list plus OpenCode's own sign-ins", () => {
    expect(credentialPaths('/Users/someone')).toEqual(expect.arrayContaining(['/Users/someone/.ssh', '/Users/someone/.aws', '/Users/someone/.kube', '/Users/someone/.local/share/opencode']));
    for (const target of credentialPaths('/Users/someone')) expect(profile).toContain(`(subpath "${target}")`);
  });

  it('lets OpenCode ask no other app to do anything', () => {
    expect(profile).toContain('(deny appleevent-send)');
    expect(profile).toContain('(deny lsopen)');
    expect(profile).toContain('(global-name "com.apple.coreservices.launchservicesd")');
  });
});

/** The sandbox for real: macOS's sandbox-exec, with a home folder of decoys. */
(fs.existsSync(SANDBOX_EXEC) ? describe : describe.skip)("OpenCode's sandbox, for real", () => {
  let root: string;
  let home: string;
  let folder: string;
  let runDir: string;
  let profile: string;
  beforeAll(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'oc-sandbox-')));
    home = path.join(root, 'home');
    folder = path.join(root, 'repo');
    runDir = path.join(root, 'unbiase-opencode-run');
    for (const dir of [home, folder, runDir, path.join(home, '.kube'), path.join(home, 'outside')]) fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(home, '.kube', 'config'), 'decoy: not a credential\n');
    fs.writeFileSync(path.join(home, 'outside', 'target.md'), 'original\n');
    // A repo can carry links that point out of it.
    fs.symlinkSync(path.join(home, 'outside', 'target.md'), path.join(folder, 'notes.md'));
    fs.symlinkSync(path.join(home, '.kube', 'config'), path.join(folder, 'kube.txt'));
    profile = path.join(runDir, 'opencode.sb');
    fs.writeFileSync(profile, openCodeProfile({ folder, runDir, home }));
  });
  afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

  const inSandbox = (script: string) => spawnSync(SANDBOX_EXEC, ['-f', profile, process.execPath, '-e', script], { cwd: folder, encoding: 'utf8' });

  it('writes in the folder and its run folder, nowhere else', () => {
    const ok = inSandbox(`require('fs').writeFileSync('inside.txt', 'ok'); require('fs').writeFileSync(${JSON.stringify(path.join(runDir, 'data.txt'))}, 'ok')`);
    expect(ok.status).toBe(0);
    const outside = inSandbox(`require('fs').writeFileSync(${JSON.stringify(path.join(home, 'outside', 'written.txt'))}, 'no')`);
    expect(outside.status).not.toBe(0);
    expect(outside.stderr).toMatch(/EPERM|operation not permitted/i);
    expect(fs.existsSync(path.join(home, 'outside', 'written.txt'))).toBe(false);
  });

  it('writes nothing through a link in the folder that points out of it', () => {
    const through = inSandbox("require('fs').appendFileSync('notes.md', 'owned\\n')");
    expect(through.status).not.toBe(0);
    expect(fs.readFileSync(path.join(home, 'outside', 'target.md'), 'utf8')).toBe('original\n');
  });

  it("reads no saved credential, not even through a link in the folder", () => {
    for (const target of [path.join(home, '.kube', 'config'), 'kube.txt']) {
      const read = inSandbox(`process.stdout.write(require('fs').readFileSync(${JSON.stringify(target)}, 'utf8'))`);
      expect(read.status).not.toBe(0);
      expect(read.stdout).not.toContain('decoy');
    }
  });
});
