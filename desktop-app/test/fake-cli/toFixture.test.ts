// eslint-disable-next-line @typescript-eslint/no-require-imports
const { toFixture, scrubLine } = require('./toFixture.js') as {
  toFixture(recording: object, options?: object): string;
  scrubLine(line: string, replace: [string, string][]): string;
};

const recording = {
  command: ['claude', '-p', 'do it', '--cwd', '/home/me/repo'],
  code: 143,
  signal: null,
  lines: [
    { t: 100, stream: 'stdout', line: JSON.stringify({ type: 'system', subtype: 'init', cwd: '/home/me/repo', skills: ['mine'], plugins: [{ name: 'p' }] }) },
    { t: 300, stream: 'stdout', line: JSON.stringify({ type: 'rate_limit_event', rate_limit_info: { utilization: 0.91, resetsAt: 1 } }) },
    { t: 350, stream: 'stderr', line: 'warning at /home/me/repo' },
    { t: 900, stream: 'note', line: 'SIGTERM sent' },
    { t: 950, stream: 'stdout', line: JSON.stringify({ type: 'user', note: 'Exit code 137' }) },
  ],
};
const replace: [string, string][] = [['/home/me/repo', '/Users/dev/demo']];
const steps = (text: string) => text.split('\n').filter((l) => l && !l.startsWith('//')).map((l) => JSON.parse(l));

describe('toFixture', () => {
  it('keeps each line with the wait before it, and the stream it came on', () => {
    const out = steps(toFixture(recording, { replace }));
    expect(out.slice(0, 3).map((s: { delayMs: number }) => s.delayMs)).toEqual([100, 200, 50]);
    expect(out[2]).toEqual({ stderr: 'warning at /Users/dev/demo', delayMs: 50 });
  });

  it("takes out this Mac's paths, the account's rate limits and the person's own skills and plugins", () => {
    const [init, limits] = steps(toFixture(recording, { replace })).map((s: { stdout?: string }) => JSON.parse(s.stdout ?? '{}'));
    expect(init).toMatchObject({ cwd: '/Users/dev/demo', skills: [], plugins: [] });
    expect(limits.rate_limit_info.utilization).toBe(0.1);
    expect(toFixture(recording, { replace })).not.toContain('/home/me');
  });

  it('turns a stopped run into an onStop step that prints what the CLI printed after the stop', () => {
    const out = steps(toFixture(recording, { replace, stopAfterMs: 5000 }));
    expect(out.slice(-3)).toEqual([
      { onStop: { stdout: [JSON.stringify({ type: 'user', note: 'Exit code 137' })], exit: 143 } },
      { sleepMs: 5000 },
      { exit: 0 },
    ]);
  });

  it('adds file edits and extra lines where asked, and says where it came from', () => {
    const text = toFixture({ ...recording, code: 0, lines: recording.lines.slice(0, 2) }, {
      note: 'A test.', writes: [{ afterLine: 0, path: 'README.md', append: 'x' }], insert: [{ afterLine: 1, stdout: 'not json' }],
    });
    expect(text.split('\n')[0]).toBe('// A test.');
    const out = steps(text);
    expect(out[1]).toEqual({ write: { path: 'README.md', append: 'x' } });
    expect(out[3]).toEqual({ stdout: 'not json' });
    expect(out.at(-1)).toEqual({ exit: 0 });
  });

  it('leaves a line that is not JSON as text, with the paths replaced', () => {
    expect(scrubLine('see /home/me/repo/a.ts', replace)).toBe('see /Users/dev/demo/a.ts');
  });
});
