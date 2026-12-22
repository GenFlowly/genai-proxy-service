import fs from 'fs';
import os from 'os';
import path from 'path';
import { forEachJsonl } from './jsonl';

describe('reading JSON Lines', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonl-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const file = (name: string, content: string) => {
    const target = path.join(dir, name);
    fs.writeFileSync(target, content);
    return target;
  };

  it('hands every whole line on, in order', async () => {
    const seen: unknown[] = [];
    const stats = await forEachJsonl(file('a.jsonl', '{"a":1}\n{"a":2}\n\n{"a":3}\n'), (v) => void seen.push(v));
    expect(seen).toEqual([{ a: 1 }, { a: 2 }, { a: 3 }]);
    expect(stats).toEqual({ lines: 4, bad: 0, truncated: false });
  });

  it('drops a last line with no newline: a writer is still on it', async () => {
    const seen: unknown[] = [];
    const stats = await forEachJsonl(file('b.jsonl', '{"a":1}\n{"a":2}\n{"a":3,"partial'), (v) => void seen.push(v));
    expect(seen).toEqual([{ a: 1 }, { a: 2 }]);
    expect(stats.truncated).toBe(true);
  });

  it('counts and skips a line that is not JSON, or too long, and never throws on content', async () => {
    const seen: unknown[] = [];
    const stats = await forEachJsonl(file('c.jsonl', `garbage\n{"ok":true}\n${'x'.repeat(50)}\n\u0000\u0001binary\n`), (v) => void seen.push(v), { maxLineChars: 40 });
    expect(seen).toEqual([{ ok: true }]);
    expect(stats.bad).toBe(3);
  });

  it('reads an empty file as nothing', async () => {
    expect(await forEachJsonl(file('d.jsonl', ''), () => undefined)).toEqual({ lines: 0, bad: 0, truncated: false });
  });
});
