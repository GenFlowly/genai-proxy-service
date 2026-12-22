import { buildHandoff, HANDOFF_CAP, HANDOFF_TTL_MS, HandoffBox, HandoffInput } from './handoff';
import type { ImportedConversation, IndexedEvent, Turn } from './model';

const conversation = (over: Partial<ImportedConversation> = {}): ImportedConversation => ({
  id: 'claude-code:abc',
  vendor: 'claude-code',
  vendorId: 'abc',
  folderId: 'w1',
  title: 'Fix the build',
  startedAt: '2026-12-19T12:00:00Z',
  endedAt: '2026-12-19T12:30:00Z',
  turns: 4,
  model: 'claude-opus-4',
  rawPath: null,
  importedAt: '2026-12-20T12:00:00Z',
  ...over,
});

const turn = (seq: number, role: Turn['role'], text: string): Turn => ({ seq, role, text, at: null });
const edit = (seq: number, path: string): IndexedEvent => ({ seq, at: null, event: { type: 'file_edit', path } });
const ran = (seq: number, command: string, status: 'started' | 'finished' = 'finished'): IndexedEvent => ({
  seq,
  at: null,
  event: status === 'started' ? { type: 'command', status, id: `k${seq}`, command } : { type: 'command', status, id: `k${seq}`, command, exitCode: 0, output: '' },
});

const input = (over: Partial<HandoffInput> = {}): HandoffInput => ({
  conversation: conversation(),
  vendorName: 'Claude Code',
  folderPath: '/Users/nk/code/website',
  turns: [
    turn(1, 'user', '  Please fix the build.\nIt fails on main.  '),
    turn(2, 'assistant', 'Looking at the failing test.'),
    turn(3, 'user', 'Thanks, go on.'),
    turn(4, 'assistant', 'Done. The tests pass now.'),
  ],
  events: [
    ran(1, 'npm test', 'started'),
    ran(2, 'npm test'),
    edit(3, 'src/b.ts'),
    edit(4, 'src/a.ts'),
    edit(5, 'src/b.ts'),
    { seq: 6, at: null, event: { type: 'command', status: 'refused', id: 'k6', command: 'rm -rf /', text: 'no' } },
    ran(7, 'npm   run\nlint'),
    { seq: 8, at: null, event: { type: 'file_read', path: 'README.md' } },
  ],
  ...over,
});

describe('buildHandoff', () => {
  test('says where the conversation was, what was asked, what was done, the turns, and where to go on', () => {
    expect(buildHandoff(input())).toBe([
      'Continuing a Claude Code conversation from 2026-12-19 in /Users/nk/code/website.',
      'Goal:\nPlease fix the build.\nIt fails on main.',
      'What was done:\n- Edited src/b.ts\n- Edited src/a.ts\n- Ran npm test\n- Ran npm run lint',
      'Recent turns:\nYou: Please fix the build.\nIt fails on main.\nAgent: Looking at the failing test.\nYou: Thanks, go on.\nAgent: Done. The tests pass now.',
      'Pick up from here.',
    ].join('\n\n'));
  });

  test('is the same text for the same input', () => {
    expect(buildHandoff(input())).toBe(buildHandoff(input()));
    expect(buildHandoff(input({ turns: [...input().turns].reverse() }))).toBe(buildHandoff(input()));
  });

  test('an unknown folder and no end date', () => {
    const text = buildHandoff(input({ folderPath: null, conversation: conversation({ endedAt: null }) }));
    expect(text.split('\n')[0]).toBe('Continuing a Claude Code conversation from 2026-12-19 in an unknown folder.');
    expect(buildHandoff(input({ conversation: conversation({ endedAt: null, startedAt: null }) })).split('\n')[0])
      .toBe('Continuing a Claude Code conversation in /Users/nk/code/website.');
  });

  test('no turns, no events: the header and the footer', () => {
    expect(buildHandoff(input({ turns: [], events: [] }))).toBe(
      'Continuing a Claude Code conversation from 2026-12-19 in /Users/nk/code/website.\n\nPick up from here.'
    );
  });

  test('the goal is clipped to 600 characters', () => {
    const text = buildHandoff(input({ turns: [turn(1, 'user', 'x'.repeat(700))], events: [] }));
    const goal = text.split('\n\n')[1];
    expect(goal.startsWith('Goal:\n')).toBe(true);
    expect(goal.length).toBe('Goal:\n'.length + 600);
    expect(goal.endsWith('…')).toBe(true);
  });

  test('the final answer is added only when the recent turns had to leave it out', () => {
    const turns = [turn(1, 'user', 'Start'), turn(2, 'assistant', 'A'.repeat(1000)), turn(3, 'user', 'B'.repeat(1000)), turn(4, 'user', 'C'.repeat(1000))];
    const text = buildHandoff(input({ turns, events: [] }), 2_500);
    expect(text).toContain('Recent turns:\nYou: CCCC');
    expect(text).not.toContain('BBBB');
    expect(text).toContain('Final answer:\nAAAA');
    expect(text.length).toBeLessThanOrEqual(2_500);
    expect(text.endsWith('Pick up from here.')).toBe(true);

    const all = buildHandoff(input({ turns, events: [] }));
    expect(all).not.toContain('Final answer:');
    expect(all).toContain('Agent: AAAA');
  });

  test('a conversation whose last turn is the person has no final answer', () => {
    const text = buildHandoff(input({ turns: [turn(1, 'user', 'Hello?')], events: [] }));
    expect(text).not.toContain('Final answer:');
    expect(text).toContain('Recent turns:\nYou: Hello?');
  });

  test('a long conversation stays under the cap and keeps the newest turns', () => {
    const turns: Turn[] = [];
    for (let i = 1; i <= 200; i++) turns.push(turn(i, i % 2 ? 'user' : 'assistant', `Turn ${i} ${'words '.repeat(80)}`));
    const events: IndexedEvent[] = [];
    for (let i = 1; i <= 500; i++) events.push(edit(i, `src/file-${i}.ts`));
    for (let i = 501; i <= 540; i++) events.push(ran(i, `npm run task-${i}`));

    const text = buildHandoff(input({ turns, events }));

    expect(text.length).toBeLessThanOrEqual(HANDOFF_CAP);
    expect(text).toContain('Goal:\nTurn 1 ');
    expect((text.match(/^- Edited /gm) ?? []).length).toBe(30);
    expect((text.match(/^- Ran /gm) ?? []).length).toBe(15);
    expect(text).toContain('Agent: Turn 200 ');
    expect(text).toContain('You: Turn 199 ');
    expect(text).not.toContain('Turn 2 ');
    expect(text).not.toContain('Final answer:');
    expect(text.endsWith('Pick up from here.')).toBe(true);
    const recent = text.slice(text.indexOf('Recent turns:'));
    const numbers = [...recent.matchAll(/Turn (\d+) /g)].map((m) => Number(m[1]));
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b));
    expect(numbers.length).toBeGreaterThan(5);
  });

  test('each recent turn is clipped to 1,500 characters', () => {
    const text = buildHandoff(input({ turns: [turn(1, 'user', 'q'), turn(2, 'assistant', 'y'.repeat(2000))], events: [] }));
    const line = text.split('\n').find((l) => l.startsWith('Agent: '))!;
    expect(line.length).toBe('Agent: '.length + 1500);
    expect(line.endsWith('…')).toBe(true);
  });

  test('never exceeds a tiny cap', () => {
    const text = buildHandoff(input(), 100);
    expect(text.length).toBeLessThanOrEqual(100);
    expect(text.startsWith('Continuing a Claude Code conversation')).toBe(true);
  });
});

describe('HandoffBox', () => {
  test('gives a handoff back once', () => {
    const box = new HandoffBox();
    const token = box.put('hello');
    expect(token).toMatch(/^[0-9a-f-]{36}$/);
    expect(box.take(token)).toBe('hello');
    expect(box.take(token)).toBeNull();
    expect(box.take('nope')).toBeNull();
  });

  test('two handoffs have different tokens', () => {
    const box = new HandoffBox();
    const a = box.put('a');
    const b = box.put('b');
    expect(a).not.toBe(b);
    expect(box.take(b)).toBe('b');
    expect(box.take(a)).toBe('a');
  });

  test('a handoff expires after ten minutes', () => {
    let now = 1_000_000;
    const box = new HandoffBox(() => now);
    const token = box.put('hello');
    now += HANDOFF_TTL_MS - 1;
    expect(box.size).toBe(1);
    now += 1;
    expect(box.size).toBe(0);
    expect(box.take(token)).toBeNull();
  });
});
