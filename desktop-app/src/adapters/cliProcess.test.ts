import os from 'os';
import { cliEnv, startCli } from './cliProcess';

describe('a CLI environment', () => {
  it('has PATH, the system basics and the named variables, nothing else', () => {
    const source = { PATH: '/ignored', HOME: '/Users/a', USER: 'a', TMPDIR: '/tmp/x', GENFLOWLY_API_ORIGIN: 'http://x', CLAUDE_CONFIG_DIR: '/c' };
    expect(cliEnv('/opt/bin:/usr/bin', ['CLAUDE_CONFIG_DIR', 'NOT_SET'], source)).toEqual({
      PATH: '/opt/bin:/usr/bin', HOME: '/Users/a', USER: 'a', TMPDIR: '/tmp/x', CLAUDE_CONFIG_DIR: '/c',
    });
  });

  it("doesn't reach the CLI with a token planted in the app's environment", async () => {
    const planted = ['GENFLOWLY', 'TEST', 'TOKEN'].join('_');
    process.env[planted] = ['planted', 'secret', String(Date.now())].join('-');
    try {
      const cli = startCli('/usr/bin/env', [], { cwd: os.tmpdir(), env: cliEnv(process.env.PATH ?? '/usr/bin:/bin', []) });
      const lines: string[] = [];
      for await (const line of cli.lines) lines.push(line);
      await cli.exited;
      const names = lines.map((line) => line.split('=')[0]).sort();
      expect(names).not.toContain(planted);
      expect(lines.join('\n')).not.toContain(process.env[planted]!);
      expect(names).toEqual(expect.arrayContaining(['HOME', 'PATH']));
      expect(names.every((name) => ['PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'LANG', '__CF_USER_TEXT_ENCODING'].includes(name))).toBe(true);
    } finally {
      delete process.env[planted];
    }
  });
});

describe('a started CLI', () => {
  it('tells its process id, which is also its process group', async () => {
    const cli = startCli('/bin/sh', ['-c', 'echo "$$ $(ps -o pgid= -p $$)"'], { cwd: os.tmpdir(), env: cliEnv('/usr/bin:/bin', []) });
    const lines: string[] = [];
    for await (const line of cli.lines) lines.push(line);
    await cli.exited;
    const [pid, pgid] = lines[0].trim().split(/\s+/).map(Number);
    expect(cli.pid).toBe(pid);
    expect(pgid).toBe(pid);
  });
});
