import fs from 'fs';
import os from 'os';
import path from 'path';
import { connectorCallRequest, engineApp, type EngineAppDeps, PIN_FILE } from '../../src/engine/app';
import { CloudGateway } from '../../src/engine/cloud';
import { LOG_MARK } from '../../src/engine/contract';
import { VendorGateway } from '../../src/engine/gateway';
import { EngineSupervisor } from '../../src/engine/supervisor';

jest.mock('../../src/engine/cloud', () => ({ ...jest.requireActual('../../src/engine/cloud'), CloudGateway: jest.fn() }));
jest.mock('../../src/engine/gateway', () => ({ ...jest.requireActual('../../src/engine/gateway'), VendorGateway: jest.fn() }));
jest.mock('../../src/engine/supervisor', () => ({ ...jest.requireActual('../../src/engine/supervisor'), EngineSupervisor: jest.fn() }));

/** What engineApp hands to the parts that guard the sidecar, by the kind of build it runs in. */
describe('how the app puts the engine together', () => {
  let dir: string;
  let tree: string;
  beforeEach(() => {
    jest.clearAllMocks();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-wire-'));
    tree = path.join(dir, 'genai-engine');
    for (const [file, text] of [[path.join(tree, 'hosts/mac/VERSION'), '0.3.1\n'], [path.join(tree, 'python3'), ''], [path.join(dir, PIN_FILE), JSON.stringify({ version: '1.2.0', manifestSha256: 'a'.repeat(64) })]]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const built = (isPackaged: boolean, env: Record<string, string>) => {
    engineApp({ isPackaged, env, appDir: dir, home: '/Users/ana', userData: path.join(dir, 'profile'), logsDir: path.join(dir, 'logs'), bundledModels: path.join(dir, 'models'), feedUrl: 'https://api.example/releases',
      runnerId: 'runner-1', vault: {}, cloud: {}, otherSecrets: () => [], log: () => undefined } as unknown as EngineAppDeps);
    const [supervisor] = jest.mocked(EngineSupervisor).mock.lastCall!;
    const [cloud] = jest.mocked(CloudGateway).mock.lastCall!;
    const [vendor] = jest.mocked(VendorGateway).mock.lastCall!;
    return { supervisor, http: [cloud.allowLoopbackHttp, vendor.allowLoopbackHttp] };
  };
  const source = () => ({ GENFLOWLY_ENGINE_SOURCE: tree, GENFLOWLY_ENGINE_PYTHON: path.join(tree, 'python3') });

  it('a package, a tree under test and a source tree run in the sandbox; only an unpackaged app can be told not to (UA-829)', () => {
    const off = { GENFLOWLY_TEST_ENGINE_SANDBOX: '0' };
    for (const [isPackaged, env] of [[true, {}], [true, off], [false, {}], [false, source()], [false, { GENFLOWLY_TEST_ENGINE_DIR: tree }]] as [boolean, Record<string, string>][]) {
      const { supervisor } = built(isPackaged, env);
      const spec = supervisor.sandbox!({ command: '/engine/python3', args: ['-m', 'hosts.mac'] } as never, { dir: '/tmp/sockets' } as never, { root: tree, packaged: isPackaged } as never);
      expect([spec.command, spec.args[0], spec.args.slice(2)]).toEqual(['/usr/bin/sandbox-exec', '-p', ['/engine/python3', '-m', 'hosts.mac']]);
      for (const part of ['(version 1)', fs.realpathSync(tree)]) expect(spec.args[1]).toContain(part);
    }
    for (const env of [off, { ...source(), ...off }]) expect(built(false, env).supervisor.sandbox).toBeUndefined();
  });

  it("engine.log gets of the sidecar's output only what its own log wrote (UA-909)", () => {
    jest.mocked(VendorGateway).mockImplementationOnce(() => ({ keysSeen: () => [] }) as unknown as VendorGateway);
    const { supervisor } = built(true, {});
    supervisor.output!('stderr', `${LOG_MARK}ERROR dbos: failed: ValueError`);
    supervisor.output!('stderr', 'ValueError: about the zebra');
    supervisor.output!('stdout', 'the zebra');
    const lines = fs.readFileSync(path.join(dir, 'logs', 'engine.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line).line);
    expect(lines).toEqual(['ERROR dbos: failed: ValueError', '[left out]', '[left out]']);
  });

  it('a release never takes a file or a vendor over http, whatever its environment says', () => {
    const http = { GENFLOWLY_TEST_GATEWAY_HTTP: '1' };
    expect([built(true, http).http, built(false, {}).http, built(false, http).http]).toEqual([[false, false], [false, false], [true, true]]);
  });
});

describe("a coding run's connector call to the sidecar (UA-964, UA-996)", () => {
  it('is signed as the other /engine/partitions routes are, without a partition, the partition and the ticket where the sidecar reads them', () => {
    const request = connectorCallRequest('acct 1', 'wiki/x', 'echo', { text: 'hi' }, 'tkt');
    expect(request).toEqual({
      method: 'POST', path: '/engine/partitions/acct%201/connectors/wiki%2Fx/call',
      headers: { 'content-type': 'application/json', 'x-engine-ticket': 'tkt' }, body: '{"tool":"echo","arguments":{"text":"hi"}}',
    });
    expect('partition' in request).toBe(false);
  });
});
