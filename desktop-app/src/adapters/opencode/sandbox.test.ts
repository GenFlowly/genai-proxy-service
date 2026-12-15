import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { CREDENTIAL_PATHS, PERSONAL_PATHS } from '../commandRules';
import { credentialPaths, gitPaths, inside, linksOutside, openCodeCacheFolder, openCodeProfile, SANDBOX_EXEC } from './sandbox';

describe("OpenCode's sandbox: the profile", () => {
  const profile = openCodeProfile({ folder: '/Users/someone/repo', runDir: '/tmp/unbiase-opencode-x', home: '/Users/someone' });

  it('lets OpenCode write only in the folder, its run folder and its cache folder', () => {
    const writable = /\(deny file-write\*\s+\(require-not \(require-any([\s\S]*?)\)\)\)/.exec(profile)![1];
    const roots = [...writable.matchAll(/\(subpath "([^"]+)"\)/g)].map((m) => m[1]);
    expect(roots).toEqual(['/Users/someone/repo', '/tmp/unbiase-opencode-x', openCodeCacheFolder('/Users/someone')]);
    expect(openCodeCacheFolder('/Users/someone')).toBe('/Users/someone/Library/Caches/Unbiase Code/opencode');
  });

  it("denies reading saved credentials, the app's list for every CLI plus OpenCode's own sign-ins", () => {
    expect(credentialPaths('/Users/someone')).toEqual(expect.arrayContaining(['/Users/someone/.ssh', '/Users/someone/.aws', '/Users/someone/.kube', '/Users/someone/.local/share/opencode']));
    expect(credentialPaths('/Users/someone')).toEqual([...CREDENTIAL_PATHS.map((name) => path.join('/Users/someone', name)), '/Users/someone/.local/share/opencode']);
    for (const target of credentialPaths('/Users/someone')) expect(profile).toContain(`(subpath "${target}")`);
  });

  it("denies reading the person's own folders, and opens none of them for a folder elsewhere", () => {
    for (const name of PERSONAL_PATHS) expect(profile).toContain(`(subpath "${path.join('/Users/someone', name)}")`);
    expect(profile).not.toContain('(allow file-read*');
  });

  it('reads a folder inside a personal folder again, after denying the personal folders', () => {
    const inDocuments = openCodeProfile({ folder: '/Users/someone/Documents/site', runDir: '/tmp/r', home: '/Users/someone' });
    const deny = inDocuments.indexOf('(subpath "/Users/someone/Documents")');
    const allow = inDocuments.indexOf('(allow file-read*\n  (subpath "/Users/someone/Documents/site"))');
    expect(deny).toBeGreaterThan(-1);
    expect(allow).toBeGreaterThan(deny);
  });

  it('denies outright the places links in the folder point to outside it', () => {
    const linked = openCodeProfile({ folder: '/Users/someone/repo', runDir: '/tmp/r', home: '/Users/someone', linkedOutside: ['/Users/someone/notes.md', '/srv/shared'] });
    expect(linked).toContain('(deny file-read* file-write*\n  (subpath "/Users/someone/notes.md")\n  (subpath "/srv/shared"))');
    expect(profile).not.toContain('file-read* file-write*');
  });

  it("lets OpenCode write nothing in the folder's .git, by its path and its real path (UA-226)", () => {
    expect(profile).toContain('(deny file-write*\n  (subpath "/Users/someone/repo/.git"))');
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

  it('lets OpenCode ask no other app to do anything', () => {
    expect(profile).toContain('(deny appleevent-send)');
    expect(profile).toContain('(deny lsopen)');
    expect(profile).toContain('(global-name "com.apple.coreservices.launchservicesd")');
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
    fs.writeFileSync(path.join(home, 'outside', 'private.txt'), 'private\n');
    fs.symlinkSync(path.join(home, 'outside', 'private.txt'), path.join(folder, 'private.txt'));
    profile = path.join(runDir, 'opencode.sb');
    fs.writeFileSync(profile, openCodeProfile({ folder, runDir, home }));
  });

  it('reads nothing through a link that points out of the folder, once the run knows of it', async () => {
    const linkedOutside = await linksOutside(folder);
    expect(linkedOutside).toEqual(expect.arrayContaining([path.join(home, 'outside', 'private.txt'), path.join(home, 'outside', 'target.md')]));
    const strict = path.join(runDir, 'strict.sb');
    fs.writeFileSync(strict, openCodeProfile({ folder, runDir, home, linkedOutside }));
    const read = spawnSync(SANDBOX_EXEC, ['-f', strict, process.execPath, '-e', "process.stdout.write(require('fs').readFileSync('private.txt', 'utf8'))"], { cwd: folder, encoding: 'utf8' });
    expect(read.status).not.toBe(0);
    expect(read.stdout).not.toContain('private');
    // The file in the folder still reads.
    fs.writeFileSync(path.join(folder, 'own.txt'), 'mine');
    expect(spawnSync(SANDBOX_EXEC, ['-f', strict, process.execPath, '-e', "process.stdout.write(require('fs').readFileSync('own.txt', 'utf8'))"], { cwd: folder, encoding: 'utf8' }).stdout).toBe('mine');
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
    fs.writeFileSync(siteProfile, openCodeProfile({ folder: site, runDir, home, linkedOutside: await linksOutside(site) }));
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

  it("reads no saved credential, not even through a link in the folder", () => {
    for (const target of [path.join(home, '.kube', 'config'), 'kube.txt']) {
      const read = inSandbox(`process.stdout.write(require('fs').readFileSync(${JSON.stringify(target)}, 'utf8'))`);
      expect(read.status).not.toBe(0);
      expect(read.stdout).not.toContain('decoy');
    }
  });
});
