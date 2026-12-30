import { runNode } from './realElectron';

describe('a script in a real Electron that fails', () => {
  const failure = (script: string, timeout: number): Error => {
    try {
      runNode('some.js', ['-e', script], timeout);
    } catch (error) {
      return error as Error;
    }
    throw new Error('It did not fail');
  };

  it.each([
    ['ends with a code', "console.error('no display'); process.exit(3)", 60_000, /^some\.js failed, code 3, signal null: no display/],
    ['takes too long', "setTimeout(() => undefined, 60_000)", 2_000, /^some\.js failed, code ETIMEDOUT, signal SIGTERM: /],
  ])('%s: the error says so, and a jest worker can send it on', (_how, script, timeout, message) => {
    const error = failure(script, timeout);
    expect(error.message).toMatch(message);
    expect(Object.keys(error)).toEqual([]);
    expect(JSON.parse(JSON.stringify({ ...error, message: error.message }))).toEqual({ message: error.message });
  });
});
