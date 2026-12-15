import fs from 'fs';
import os from 'os';
import path from 'path';
import { RunnerLog, scrub } from './log';

// Fake tokens, put together here so the source holds nothing that looks like a credential.
const b64 = (text: string) => Buffer.from(text).toString('base64url');
const JWT = [b64('{"alg":"RS256"}'), b64('{"sub":"user"}'), b64('signature-value')].join('.');

describe('scrub', () => {
  it('takes out held tokens, anything after Bearer, and JWTs', () => {
    expect(scrub('token=tok-secret-1 more', ['tok-secret-1'])).toBe('token=[token] more');
    expect(scrub('Authorization: Bearer abc.def', [])).toBe('Authorization: Bearer [token]');
    expect(scrub(`saw ${JWT} here`, [])).toBe('saw [token] here');
  });
});

describe('RunnerLog', () => {
  let dir: string;
  beforeEach(() => (dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-log-'))));
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('writes JSON lines, and never the token, wherever it turns up', () => {
    const token = ['tok', 'very', 'secret', '123'].join('-');
    const log = new RunnerLog(path.join(dir, 'runner.log'), () => [token], 1_000_000, () => new Date('2026-12-12T10:00:00Z'));
    log.write('connected', { runnerId: 'r1' });
    log.write('runner error', { message: `request failed with Bearer ${token}` });
    log.write(`odd ${token}`, { header: `Authorization: Bearer ${JWT}`, note: token });
    const text = fs.readFileSync(path.join(dir, 'runner.log'), 'utf8');
    expect(text).not.toContain(token);
    expect(text).not.toContain(JWT);
    expect(JSON.parse(text.split('\n')[0])).toEqual({ at: '2026-12-12T10:00:00.000Z', event: 'connected', runnerId: 'r1' });
    expect(fs.statSync(path.join(dir, 'runner.log')).mode & 0o777).toBe(0o600);
  });

  it('rolls over past its size', () => {
    const log = new RunnerLog(path.join(dir, 'runner.log'), () => [], 200);
    for (let i = 0; i < 10; i++) log.write('heartbeat', { i });
    expect(fs.existsSync(path.join(dir, 'runner.1.log'))).toBe(true);
    expect(fs.statSync(path.join(dir, 'runner.log')).size).toBeLessThanOrEqual(200);
  });
});
