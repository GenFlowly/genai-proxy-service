import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { HOLD_MS } from '../../src/main/jobDialogs';
import { compileSources } from '../helpers/compiled';

interface Outcome {
  holdMs: number;
  doubleClicks: { gap: number; alone: number; first: unknown; after: unknown; then: unknown }[];
  oneByOne: { most: number; titles: string[]; shown: string[]; answers: unknown[] };
  heldAgainMs: number;
  /** What a change of the page's size or of what is in it did to a dialog that was read. */
  changed: Record<string, unknown>;
  [press: string]: unknown;
}

/** The real dialogs, in Electron and hidden, pressed with real input events (test/helpers/dialogPresses.js). */
describe('a press allows something only if it was meant for the dialog it lands on (UA-803)', () => {
  jest.setTimeout(240_000);
  let out: Outcome;
  beforeAll(() => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dialog-presses-'));
    try {
      compileSources(dir);
      const spec = path.join(dir, 'spec.json');
      const result = path.join(dir, 'out.json');
      fs.writeFileSync(spec, JSON.stringify({ sources: dir, out: result }));
      execFileSync(process.execPath, [path.join(__dirname, '../../node_modules/electron/cli.js'), path.join(__dirname, '../helpers/dialogPresses.js'), spec], { stdio: ['ignore', 'ignore', 'pipe'], timeout: 200_000 });
      out = JSON.parse(fs.readFileSync(result, 'utf8')) as Outcome;
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the second click of a double click allows nothing in the dialog that comes next; a click once it was seen does', () => {
    expect(out.doubleClicks).toEqual([0, 120, 200, 300, 600].map((gap) => ({ gap, alone: 1, first: 'always', after: 'open', then: 'always' })));
  });

  it('no press counts before the hold is over, nor one that began before that', () => {
    expect(out.holdMs).toBe(HOLD_MS);
    expect([out.hammered, out.pressedBefore, out.pressedAfter]).toEqual(['open', 'open', 'always']);
  });

  it('a dialog that lost the front is held at once, and again for as long once it is back', () => {
    expect(out.behind).toEqual(['open', true]);
    expect([out.backInFront, out.freeAgain]).toEqual(['open', 'allow']);
    expect(out.heldAgainMs).toBeGreaterThanOrEqual(HOLD_MS);
  });

  it('a key that was down before counts no more than a click; a new press does, and so does an assistive app', () => {
    const run = { level: 'read', remember: 'run', servers: [] };
    expect([out.heldKey, out.newKey, out.heldSpace, out.newSpace]).toEqual(['open', run, 'open', true]);
    expect([out.assistedEarly, out.assisted]).toEqual(['open', 'always']);
  });

  it('what exists nowhere else is deleted only with its own box ticked; Return as the window opens is Cancel (UA-830)', () => {
    expect(out.unticked).toEqual(['open', false]);
    expect([out.ticked, out.returnAtOnce]).toEqual([true, false]);
  });

  it('what was not read to its end stays held', () => {
    expect(out.unread).toEqual(['open', expect.stringMatching(/^\d+ more lines\. Scroll to the end to run it\.$/)]);
    expect(out.readToTheEnd).toEqual({ level: 'read', remember: 'run', servers: [] });
  });

  it('a no meant for the dialog before leaves the next one open; one once it was seen is a Deny, also at once after it comes back to the front', () => {
    expect(out.early).toEqual(['deny', 'open']);
    expect(out.heldNo).toBe('open');
    expect(out.denies).toEqual(['deny', 'deny']);
  });

  it.each(['smaller', 'zoomed', 'longer'])('what was read is to be read again once it no longer fits: %s', (change) => {
    expect(out.changed[change]).toEqual({
      before: true, held: true, note: expect.stringMatching(/^\d+ more lines?\. Scroll to the end to run it\.$/), answer: 'open', then: change === 'longer' ? 'edit_and_run' : 'read',
    });
  });

  it('one dialog is open at a time in the whole app; one that was stopped in the line never opens', () => {
    expect(out.oneByOne).toEqual({
      most: 1,
      titles: ['Allow this local MCP server to run on this Mac?', 'Run Codex?', 'Let Codex read a file outside the folder?', 'A local MCP server needs a secret', 'Remove it?'],
      shown: ['server', 'run', 'path'],
      answers: ['deny', null, null, 'deny', null, false],
    });
  });

  it('a page as long as a window opens is shown, and a longer one refused at once', () => {
    expect(out.longest).toEqual([2 * 1024 * 1024, '/bin/sh -c '.length]);
    expect(out.tooLong).toEqual(['threw Too long to show in a dialog.', true, 0]);
    expect(out.bare).toBe('ERR_INVALID_URL');
  });
});
