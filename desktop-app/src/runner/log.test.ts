import fs from 'fs';
import os from 'os';
import path from 'path';
import { RunnerLog, scrub } from './log';
import { plant, scan } from '../../test/helpers/secretScan';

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

  it('masks a planted secret it holds wherever it is logged, so the scan finds nothing in the log (UA-463)', () => {
    const dialog = plant('dialog');
    const file = path.join(dir, 'runner.log');
    const log = new RunnerLog(file, () => [dialog.token, dialog.key, dialog.password]);
    log.write('mcp server started', { server: 'lms_1', env: `GITHUB_TOKEN=${dialog.token}`, key: dialog.key });
    log.write(`odd ${dialog.password}`, { header: `Authorization: Bearer ${dialog.token}`, argv: ['--key', dialog.key].join(' ') });
    expect(scan(dialog, { files: [file] })).toEqual([]);
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(lines[0]).toMatchObject({ event: 'mcp server started', server: 'lms_1', env: 'GITHUB_TOKEN=[token]', key: '[token]' });
    expect(lines[1]).toMatchObject({ event: 'odd [token]', header: 'Authorization: Bearer [token]', argv: '--key [token]' });
  });

  it('rolls over past its size', () => {
    const log = new RunnerLog(path.join(dir, 'runner.log'), () => [], 200);
    for (let i = 0; i < 10; i++) log.write('heartbeat', { i });
    expect(fs.existsSync(path.join(dir, 'runner.1.log'))).toBe(true);
    expect(fs.statSync(path.join(dir, 'runner.log')).size).toBeLessThanOrEqual(200);
  });
});
