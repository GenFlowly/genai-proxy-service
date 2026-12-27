import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { compileSources } from '../helpers/compiled';

interface Outcome { answers: Record<string, unknown>; late: unknown; opened: string[]; closedBy: string; windowsAtEnd: number; ms: number; again?: [number, number] }

/** The real dialogs and gates, in Electron and hidden, with questions from a run, agents and Settings waiting at once (test/helpers/dialogQuit.js). */
describe('the app quits while questions wait (UA-803)', () => {
  jest.setTimeout(120_000);
  let dir: string;
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dialog-quit-'));
    compileSources(dir);
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  const quit = (by: string): Outcome => {
    const spec = path.join(dir, `${by}.json`);
    const out = path.join(dir, `${by}-out.json`);
    fs.writeFileSync(spec, JSON.stringify({ sources: dir, out, by }));
    execFileSync(process.execPath, [path.join(__dirname, '../../node_modules/electron/cli.js'), path.join(__dirname, '../helpers/dialogQuit.js'), spec], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 60_000 });
    return JSON.parse(fs.readFileSync(out, 'utf8')) as Outcome;
  };
  const UNANSWERED = {
    agentServer: null, agentOther: null, agentAddress: false, runServer: null, run: null, path: null, secret: null, settingsTest: null, settingsConnect: false, settingsRemove: false,
  };

  it.each([['quit', 'quit'], ['update', 'updater']])('by %s: each ends without an answer, none opens, and the app is gone at once', (by, closedBy) => {
    const { ms, ...out } = quit(by);
    expect(out).toEqual({ answers: UNANSWERED, late: null, opened: [], closedBy, windowsAtEnd: 0 });
    expect(ms).toBeLessThan(5_000);
  });

  it('the app is wired so: the job ends first, then its questions, before anything of the quit is waited for', () => {
    const main = fs.readFileSync(path.join(__dirname, '../../src/main/main.ts'), 'utf8');
    const quitting = main.slice(main.indexOf("app.on('before-quit'"));
    const steps = ['event.preventDefault();', 'const ended = jobs.quit();', 'dialogs.leave();', 'void ended.finally('].map((step) => quitting.indexOf(step));
    expect(steps.every((at, i) => at > (steps[i - 1] ?? 0))).toBe(true);
    expect(main).toMatch(/leaving: \(is\) => \{\s*if \(is\) dialogs\.leave\(\);\s*else if \(!quitRequested\) dialogs\.stay\(\);/);
  });

  it('an update that could not restart the app leaves its questions working', () => {
    const out = quit('called off');
    expect(out.answers).toMatchObject(UNANSWERED);
    expect(out.again).toEqual([0, 1]);
  });
});
