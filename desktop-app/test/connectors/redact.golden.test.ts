import fs from 'fs';
import path from 'path';
import { redact } from '../../src/connectors/redact';

/** safe_client.redact's own answers (fixtures/generate.py, run on the cloud's Python). */
const cases = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'golden', 'redaction.json'), 'utf8')) as { secrets: string[]; text: string; cutOff: boolean; redacted: string }[];

describe("the gateway's redaction is the cloud's (safe_client.redact)", () => {
  it('has the cases', () => expect(cases.length).toBeGreaterThan(50));

  it.each(cases.map((c, i) => [i, c] as const))('case %i', (_i, c) => {
    expect(redact(c.text, c.secrets.map((value) => ({ value, replacement: '[redacted]' })), c.cutOff)).toBe(c.redacted);
  });

  it('puts each secret\'s own replacement in its place', () => {
    const text = 'a=sk-first-123456 b=c2stc2Vjb25kLTY1NDMyMQ c=%73k-second-654321';
    expect(redact(text, [{ value: 'sk-first-123456', replacement: 'gateway.key.a.' }, { value: 'sk-second-654321', replacement: 'gateway.key.b.' }]))
      .not.toMatch(/sk-first|sk-second|c2stc2Vjb25kLTY1NDMyMQ/);
    expect(redact('x sk-first-123456 y', [{ value: 'sk-first-123456', replacement: 'gateway.key.a.' }])).toBe('x gateway.key.a. y');
  });
});
