import { reviewPrompt, whatHappened } from './reviewRun';

describe('the review pass prompt (UA-404)', () => {
  it('says what was asked, done and answered, and what to keep', () => {
    const text = reviewPrompt({
      task: 'Fix the flaky test',
      result: { status: 'finished', exitCode: 0, finalAnswer: 'Done: the test waited on the wrong promise.' },
      events: [
        { type: 'file_edit', path: 'src/a.test.ts' },
        { type: 'file_edit', path: 'src/a.test.ts' },
        { type: 'command', status: 'finished', id: 'k1', command: 'npm   test', exitCode: 0, output: '' },
        { type: 'command', status: 'refused', id: 'k2', command: 'rm -rf /', text: 'no' },
      ],
    });
    expect(text).toContain('The task was:\nFix the flaky test');
    expect(text).toContain('- Edited src/a.test.ts\n- Ran npm test');
    expect(text).not.toContain('rm -rf');
    expect(text).toContain('The final answer was:\nDone: the test waited on the wrong promise.');
    expect(text).toContain('at most three short notes');
  });

  it('says so when nothing was done', () => {
    expect(whatHappened([])).toEqual([]);
    expect(reviewPrompt({ task: 't', result: { status: 'finished', exitCode: 0 }, events: [] })).toContain('Nothing was edited and no command ran.');
  });
});
