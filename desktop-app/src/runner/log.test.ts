import fs from 'fs';
import os from 'os';
import path from 'path';
import { describeError, LOG_VERSION, RunnerLog, scrub } from './log';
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

describe('describeError', () => {
  const told = (error: unknown) => describeError(error).replace(/ at .*/, '');

  it('says the class, the codes and the frames, never the text, also of what led to it', () => {
    const cause = Object.assign(new TypeError('the zebra asked'), { code: 'ECONNREFUSED' });
    const said = describeError(new Error('no answer about the zebra\n    at zebra (somewhere)', { cause }));
    expect(said).toMatch(/^Error at .*log\.test\.ts:\d+:\d+.* from TypeError \(ECONNREFUSED\) at .*log\.test\.ts/);
    expect(said).not.toContain('zebra');
    expect(describeError('zebra')).toBe('string');
  });

  it('a code is told when it is one: a key, an id or a sentence is not', () => {
    const of = (fields: object, text = 'zebra') => told(Object.assign(new Error(text), fields));
    expect(of({ code: 'ENOENT' })).toBe('Error (ENOENT)');
    expect(of({ domain: 'SQRLCodeSignatureErrorDomain', code: -9 })).toBe('Error (SQRLCodeSignatureErrorDomain -9)');
    expect(of({ kind: 'corrupt', status: 502 })).toBe('Error (corrupt 502)');
    expect(of({}, 'TOOL_CALL_DENIED')).toBe('Error (TOOL_CALL_DENIED)');
    for (const code of [['sk', 'proj', 'a1B2'.repeat(5)].join('-'), 'a1B2'.repeat(8), '0b9f3c1e-0f7a-4c57-9a3e-5d1f0c2b7a88', 'CU-20418', 'about the zebra', {}, true]) expect(of({ code })).toBe('Error');
    expect(of({}, 'ZEBRA')).toBe('Error');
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
    expect(JSON.parse(text.split('\n')[0])).toEqual({ at: '2026-12-12T10:00:00.000Z', v: LOG_VERSION, event: 'connected', runnerId: 'r1' });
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
