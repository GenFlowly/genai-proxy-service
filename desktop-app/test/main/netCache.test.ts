import fs from 'fs';
import path from 'path';
import { NetCache, uncached } from '../../src/main/netCache';

/** The app's own calls leave nothing in Chromium's cache, and the cache goes with an account's data (UA-841). */
describe("the app's calls and Chromium's cache", () => {
  it('no call of the app is kept in the cache, whatever it asks for itself', async () => {
    const asked: RequestInit[] = [];
    const fetch = uncached<RequestInit>(async (_url, init) => { asked.push(init); return new Response('{}'); });
    await fetch('https://api.example/a', { method: 'POST', body: 'x' });
    await fetch('https://api.example/b', { cache: 'force-cache' });
    expect(asked).toEqual([{ method: 'POST', body: 'x', cache: 'no-store' }, { cache: 'no-store' }]);
    // The main process has one way out over Chromium's network stack, and it is this one.
    const src = path.join(__dirname, '../../src');
    const calls = (fs.readdirSync(src, { recursive: true }) as string[]).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .flatMap((f) => fs.readFileSync(path.join(src, f), 'utf8').split('\n').filter((line) => /\bnet\.(fetch|request)\(|session\.fetch\b|defaultSession\.fetch\b/.test(line)).map((line) => [f, line.trim()]));
    expect(calls).toEqual([[path.join('main', 'main.ts'), 'const appFetch = uncached<RequestInit>((url, init) => net.fetch(url, init));']]);
  });

  /** A profile's cache and its note of whether it was emptied. */
  function cache(noted: { cleared?: boolean } = {}) {
    let note = noted;
    const seen = { cleared: 0, fails: false, log: [] as string[] };
    const clear = async () => { if (seen.fails) throw new Error('busy'); seen.cleared += 1; };
    const make = () => new NetCache({ clear, done: { read: () => note, write: (value) => { note = value; } }, log: (event) => { seen.log.push(event); } });
    return { seen, make, note: () => note };
  }

  it('is emptied once after the update, and at every removal', async () => {
    const t = cache();
    await t.make().clearOwed();
    await t.make().clearOwed();
    expect(t.seen.cleared).toBe(1);
    await t.make().clear();
    expect(t.seen.cleared).toBe(2);
    await t.make().clearOwed();
    expect(t.seen.cleared).toBe(2);
  });

  it("a removal whose cache couldn't be emptied goes through, and the next start empties it", async () => {
    const t = cache({ cleared: true });
    t.seen.fails = true;
    await t.make().clear();
    expect([t.note(), t.seen.log]).toEqual([{ cleared: false }, ['network cache not cleared']]);
    t.seen.fails = false;
    await t.make().clearOwed();
    expect([t.note(), t.seen.cleared]).toEqual([{ cleared: true }, 1]);
  });

  it('the app empties it at a start and with an account', () => {
    const main = fs.readFileSync(path.join(__dirname, '../../src/main/main.ts'), 'utf8');
    expect(main).toMatch(/const netCache = new NetCache\(\{\s+clear: \(\) => session\.defaultSession\.clearCache\(\),/);
    expect(main).toContain('void netCache.clearOwed();');
  });
});
