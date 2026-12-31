import fs from 'fs';
import os from 'os';
import path from 'path';
import { newToken } from '../../src/engine/auth';
import { deviceAad, deviceKeyId, unwrap, wrapForDevice, wrappedKeysPort, WrappedKeyItem } from '../../src/engine/deviceKeys';
import { VendorGateway } from '../../src/engine/gateway';
import { EngineHost } from '../../src/engine/hostServer';
import { engineRequest } from '../../src/engine/unixHttp';
import { generateDeviceKeyPair } from '../../src/main/devices';
import { MemoryVault } from '../../src/runner/secrets';

const ACCOUNT = 'cus_1';
const MAC = '7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

describe('keys the cloud wrapped for this Mac (UA-634)', () => {
  const pair = generateDeviceKeyPair();
  const other = generateDeviceKeyPair();
  let vault: MemoryVault;
  let notices: { code: string; params: Record<string, string> }[];
  let logged: string[];
  let scrubbed: string[];
  let inUse: () => boolean;

  const port = () => wrappedKeysPort({
    vault,
    deviceId: MAC,
    privateKey: async () => pair.privateKeyPem,
    syncing: () => false, inUse: () => inUse(), notice: (code, params) => notices.push({ code, params }),
    kept: (value) => scrubbed.push(value),
    log: (event, fields) => logged.push(`${event} ${JSON.stringify(fields ?? {})}`),
  });

  const item = (kind: string, vendor: string, namespace: WrappedKeyItem['namespace'], name: string, plaintext: string, extra: Partial<WrappedKeyItem> = {}): WrappedKeyItem => ({
    kind,
    vendor,
    namespace,
    name,
    blob: wrapForDevice(plaintext, pair.publicKey, ACCOUNT, MAC, kind, vendor),
    updatedAt: '2026-12-20T00:00:00Z',
    setOn: 'website',
    label: 'Anthropic',
    ...extra,
  });

  beforeEach(() => {
    vault = new MemoryVault();
    notices = [];
    logged = [];
    scrubbed = [];
    inUse = () => true;
  });

  it('round-trips through the device key, bound to the account, the Mac, the kind and the vendor', () => {
    const blob = wrapForDevice('sk-ant-1', pair.publicKey, ACCOUNT, MAC, 'llm', 'CLAUDE');
    expect(blob.deviceKeyId).toBe(deviceKeyId(pair.publicKey));
    expect(blob.aad).toBe(`gfy-device-key:v1\n${ACCOUNT}\n${MAC}\nllm\nCLAUDE`);
    expect(unwrap(blob, pair.privateKeyPem, deviceAad(ACCOUNT, MAC, 'llm', 'CLAUDE'))).toBe('sk-ant-1');
    expect(() => unwrap(blob, other.privateKeyPem, blob.aad)).toThrow();
    expect(() => unwrap(blob, pair.privateKeyPem, deviceAad(ACCOUNT, MAC, 'llm', 'OPENAI'))).toThrow();
    expect(() => unwrap({ ...blob, aad: deviceAad(ACCOUNT, MAC, 'llm', 'OPENAI') }, pair.privateKeyPem, deviceAad(ACCOUNT, MAC, 'llm', 'OPENAI'))).toThrow();
  });

  it('stores a new key, keeps the same one, and refuses a blob for another device key', async () => {
    const forOther = { ...item('llm', 'OPENAI', 'llm', 'openai', 'sk-o-1'), blob: wrapForDevice('sk-o-1', other.publicKey, ACCOUNT, MAC, 'llm', 'OPENAI') };
    const outcome = await port().apply(ACCOUNT, [item('llm', 'CLAUDE', 'llm', 'anthropic', 'sk-ant-1'), forOther]);
    expect(outcome).toEqual({ accepted: [{ kind: 'llm', vendor: 'CLAUDE' }], kept: [{ kind: 'llm', vendor: 'OPENAI' }] });
    expect(await vault.get('llm', `${ACCOUNT}/anthropic`)).toBe('sk-ant-1');
    expect(await vault.get('llm', `${ACCOUNT}/openai`)).toBeNull();
    expect(scrubbed).toEqual(['sk-ant-1']);
    expect(notices).toEqual([]);

    const again = await port().apply(ACCOUNT, [item('llm', 'CLAUDE', 'llm', 'anthropic', 'sk-ant-1', { setHere: true })]);
    expect(again).toEqual({ accepted: [], kept: [{ kind: 'llm', vendor: 'CLAUDE', same: true }] });
    expect(notices).toEqual([]);
    expect(logged.join('\n')).not.toContain('sk-ant-1');
  });

  it('replaces a key this Mac set itself when the cloud\'s is newer, and tells the page; a newer local key stays', async () => {
    await vault.set('llm', `${ACCOUNT}/anthropic`, 'sk-mine');
    const replaced = await port().apply(ACCOUNT, [item('llm', 'CLAUDE', 'llm', 'anthropic', 'sk-theirs', {
      localUpdatedAt: '2026-12-19T00:00:00Z', setHere: true, setOn: 'website', updatedAt: '2026-12-20T00:00:00Z',
    })]);
    expect(replaced.accepted).toEqual([{ kind: 'llm', vendor: 'CLAUDE' }]);
    expect(await vault.get('llm', `${ACCOUNT}/anthropic`)).toBe('sk-theirs');
    expect(notices).toEqual([{ code: 'KEY_REPLACED_ELSEWHERE', params: { vendor: 'Anthropic', setOn: 'website', replacedAt: '2026-12-20T00:00:00Z' } }]);

    await vault.set('llm', `${ACCOUNT}/openai`, 'sk-newer-here');
    const kept = await port().apply(ACCOUNT, [item('llm', 'OPENAI', 'llm', 'openai', 'sk-older-there', {
      localUpdatedAt: '2026-12-21T00:00:00Z', setHere: true,
    })]);
    expect(kept).toEqual({ accepted: [], kept: [{ kind: 'llm', vendor: 'OPENAI' }] });
    expect(await vault.get('llm', `${ACCOUNT}/openai`)).toBe('sk-newer-here');
    expect(notices).toHaveLength(1);
  });

  it('a cloud key replacing a cloud key is no notice, and a vector DB config lands as its token with the endpoint answered', async () => {
    await vault.set('llm', `${ACCOUNT}/anthropic`, 'sk-old-cloud');
    const quiet = await port().apply(ACCOUNT, [item('llm', 'CLAUDE', 'llm', 'anthropic', 'sk-new-cloud', { localUpdatedAt: '2026-12-10T00:00:00Z', setHere: false })]);
    expect(quiet.accepted).toHaveLength(1);
    expect(notices).toEqual([]);

    const vector = await port().apply(ACCOUNT, [item('vectordb', 'Zilliz', 'vectordb', 'zilliz', JSON.stringify({ token: 'tok-1', endpoint: 'https://z.example' }))]);
    expect(vector.accepted).toEqual([{ kind: 'vectordb', vendor: 'Zilliz', endpoint: 'https://z.example' }]);
    expect(await vault.get('vectordb', `${ACCOUNT}/zilliz`)).toBe('tok-1');
    const broken = await port().apply(ACCOUNT, [item('vectordb', 'Zilliz', 'vectordb', 'zilliz', 'not json')]);
    expect(broken.kept).toEqual([{ kind: 'vectordb', vendor: 'Zilliz' }]);
  });

  it("a vector DB's key is the same one only at the same address: where just that differs, the later one stays (UA-844)", async () => {
    const [before, set, later] = ['2026-12-19T00:00:00Z', '2026-12-20T00:00:00Z', '2026-12-21T00:00:00Z'];
    const id = { kind: 'vectordb', vendor: 'Zilliz' };
    await vault.set('vectordb', `${ACCOUNT}/zilliz`, 'tok-1');
    const pulled = async (extra: Partial<WrappedKeyItem>) =>
      port().apply(ACCOUNT, [item('vectordb', 'Zilliz', 'vectordb', 'zilliz', JSON.stringify({ token: 'tok-1', endpoint: 'https://cloud.example' }), { updatedAt: set, setHere: true, ...extra })]);

    expect(await pulled({ localEndpoint: 'https://cloud.example', localUpdatedAt: later })).toEqual({ accepted: [], kept: [{ ...id, same: true }] });
    expect(await pulled({ localEndpoint: 'https://mine.example', localUpdatedAt: later })).toEqual({ accepted: [], kept: [id] });
    expect(notices).toEqual([]);
    for (const older of [{ localEndpoint: 'https://mine.example', localUpdatedAt: before }, { localEndpoint: null, localUpdatedAt: before }, {}]) {
      expect(await pulled(older)).toEqual({ accepted: [{ ...id, endpoint: 'https://cloud.example' }], kept: [] });
    }
    expect(notices).toHaveLength(3);
    expect(await vault.get('vectordb', `${ACCOUNT}/zilliz`)).toBe('tok-1');
  });

  it('while a "Sync this Mac" runs none is taken: the sidecar is told to ask again (UA-663)', async () => {
    let syncing = true;
    const busy = wrappedKeysPort({ vault, deviceId: MAC, privateKey: async () => pair.privateKeyPem, syncing: () => syncing, inUse: () => true, notice: () => undefined, log: () => undefined });
    const pulled = item('llm', 'CLAUDE', 'llm', 'anthropic', 'sk-cloud');
    await expect(busy.apply(ACCOUNT, [pulled])).rejects.toThrow('A Sync runs');
    expect(await vault.get('llm', `${ACCOUNT}/anthropic`)).toBeNull();
    syncing = false;
    expect((await busy.apply(ACCOUNT, [pulled])).accepted).toHaveLength(1);
  });

  it('an account that signed out gets no key on this Mac any more, one that was just being kept included (UA-840)', async () => {
    const pulled = [item('llm', 'CLAUDE', 'llm', 'anthropic', 'sk-cloud'), item('llm', 'OPENAI', 'llm', 'openai', 'sk-other')];
    inUse = () => false;
    await expect(port().apply(ACCOUNT, pulled)).rejects.toThrow('not in use');
    expect([scrubbed, [...vault.values.keys()]]).toEqual([[], []]);

    // The sign-out deletes the keys it finds, and the vault hasn't written this one yet.
    inUse = () => true;
    const set = vault.set.bind(vault);
    vault.set = async (...given) => {
      inUse = () => false;
      await set(...given);
    };
    await expect(port().apply(ACCOUNT, pulled)).rejects.toThrow('not in use');
    expect([...vault.values.keys()]).toEqual([]);
  });

  it('without a device key nothing opens', async () => {
    const none = wrappedKeysPort({ vault, deviceId: MAC, privateKey: async () => null, syncing: () => false, inUse: () => true, notice: () => undefined, log: () => undefined });
    await expect(none.apply(ACCOUNT, [item('llm', 'CLAUDE', 'llm', 'anthropic', 'x')])).rejects.toThrow();
  });

  describe('on the host socket', () => {
    let dir: string;
    let socket: string;
    let host: EngineHost;
    const token = newToken();

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-keys-'));
      socket = path.join(dir, 'host.sock');
      host = new EngineHost({
        gateway: new VendorGateway({ key: async () => null, log: () => undefined }),
        coding: { start: async () => ({ status: 404, code: 'NOT_FOUND' }), get: () => null, events: () => null, questions: () => [], ended: () => null, answer: () => false, stop: () => false, watch: () => () => undefined } as never,
        mcp: { call: async () => null, connector: async () => null } as never,
        wrappedKeys: port(),
        runActive: () => undefined,
        knownPartition: (p) => p === ACCOUNT,
        log: (event, fields) => logged.push(`${event} ${JSON.stringify(fields ?? {})}`),
      });
      await host.start(socket, token);
    });

    afterEach(async () => {
      await host.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const post = async (body: unknown, partition: string | null = ACCOUNT) => {
      const reply = await engineRequest(socket, token, { method: 'POST', path: '/host/keys/wrapped', partition, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } });
      return { status: reply.status, body: JSON.parse(reply.body.toString() || 'null') };
    };

    it('takes the sidecar\'s blobs for the partition and answers what it kept, with no value in the log', async () => {
      const reply = await post({ keys: [item('llm', 'CLAUDE', 'llm', 'anthropic', 'sk-ant-9')] });
      expect(reply).toEqual({ status: 200, body: { accepted: [{ kind: 'llm', vendor: 'CLAUDE' }], kept: [] } });
      expect(await vault.get('llm', `${ACCOUNT}/anthropic`)).toBe('sk-ant-9');
      expect(logged.join('\n')).toContain('engine wrapped keys {"accepted":1,"kept":0}');
      expect(logged.join('\n')).not.toContain('sk-ant-9');
    });

    it('puts no key in the vault once the sidecar hung up: one may have been typed here since', async () => {
      const [get, gone] = [vault.get.bind(vault), new AbortController()];
      const looked = new Promise<void>((resolve) => {
        vault.get = async (...given) => {
          const its = await get(...given);
          resolve();
          await new Promise((go) => setTimeout(go, 200));
          return its;
        };
      });
      const asked = engineRequest(socket, token, { method: 'POST', path: '/host/keys/wrapped', partition: ACCOUNT, body: JSON.stringify({ keys: [item('llm', 'CLAUDE', 'llm', 'anthropic', 'sk-cloud')] }), signal: gone.signal });
      await looked;
      gone.abort();
      await expect(asked).rejects.toThrow();
      while (!logged.some((line) => line.startsWith('engine wrapped keys not opened'))) await new Promise((go) => setTimeout(go, 20));
      expect([...vault.values.keys()]).toEqual([]);
    });

    it('refuses a body that is not a list of wrapped keys, and a partition this Mac does not know', async () => {
      expect((await post({ keys: 'x' })).status).toBe(400);
      expect((await post({ keys: [{ kind: 'llm', vendor: 'CLAUDE', namespace: 'ssh', name: 'anthropic', blob: {}, updatedAt: 'x', setOn: 'y' }] })).status).toBe(400);
      const vector = item('vectordb', 'Zilliz', 'vectordb', 'zilliz', JSON.stringify({ token: 'tok-1', endpoint: 'https://z.example' }));
      expect((await post({ keys: [{ ...vector, localEndpoint: 7 }] })).status).toBe(400);
      expect((await post({ keys: [{ ...vector, localEndpoint: null }] })).status).toBe(200);
      expect((await post({ keys: [] }, 'cus_other')).status).toBe(403);
      expect((await post({ keys: [] }, null)).status).toBe(400);
    });
  });
});
