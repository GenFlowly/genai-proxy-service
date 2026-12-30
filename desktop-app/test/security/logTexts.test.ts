import fs from 'fs';
import path from 'path';

const SRC = path.join(__dirname, '..', '..', 'src');
const CALL = /\b(?:log|write)(?:\?\.)?\((?=\s*['"`])/g;
const TEXT = /\.(?:message|stack)\b|String\(\s*(?:e|err|error|failure|reason)\b|\$\{\s*(?:e|err|error|failure)\s*\}/;

/** Every `log('…', …)` of `source` that holds an error's text. */
function textLines(source: string): string[] {
  return [...source.matchAll(CALL)].flatMap(({ index, 0: name }) => {
    let depth = 1;
    let end = index + name.length;
    while (depth > 0 && end < source.length) depth += { '(': 1, ')': -1 }[source[end++]] ?? 0;
    const call = source.slice(index, end);
    return TEXT.test(call) ? [call] : [];
  });
}

describe('an error in the logs (UA-909)', () => {
  it("is told by describeError, never with its text: it quotes what a tool or the person said, and people send us the logs", () => {
    const files = (fs.readdirSync(SRC, { recursive: true }) as string[]).filter((file) => file.endsWith('.ts') && !file.endsWith('.test.ts'));
    expect(files.length).toBeGreaterThan(100);
    expect(files.flatMap((file) => textLines(fs.readFileSync(path.join(SRC, file), 'utf8')).map((call) => `${file}: ${call}`))).toEqual([]);
  });

  it('the check finds one', () => {
    for (const call of ["log('x', { message: (error as Error).message })", "this.options.log?.('x', { reason: String(error) })", "log.write('x', {\n  why: `no ${error}`,\n})"]) {
      expect(textLines(`${call};`)).toEqual([call.slice(call.search(/log|write/) + (call.startsWith('log.') ? 4 : 0))]);
    }
    expect(textLines("log('x', { error: describeError(error) }); throw new Failed(error.message);")).toEqual([]);
  });
});
