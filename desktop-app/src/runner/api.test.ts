import { version as VERSION } from '../../package.json';
import { desktopMarker, parseMarker } from '../main/userAgent';
import { accountOrLocal, ApiReply, RunnerApi, Unreachable, updateRequired, UpdateRequiredError } from './api';

const RUNNER = '7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';

function fakeFetch(reply: { status: number; text: string } | Error) {
  return jest.fn(async (_url: string, _init: object) => {
    if (reply instanceof Error) throw reply;
    return { status: reply.status, text: async () => reply.text };
  });
}

describe('RunnerApi', () => {
  it('registers with the token, the runner id and its details', async () => {
    const fetchImpl = fakeFetch({ status: 200, text: '{"runnerId":"r-1"}' });
    const api = new RunnerApi('http://localhost:3000', () => 'tok', { fetch: fetchImpl });
    const reply = await api.register('r-1', { deviceName: 'Mac', appVersion: '0.1.0', adapters: [] });
    expect(reply).toEqual({ status: 200, body: { runnerId: 'r-1' } });
    const [url, init] = fetchImpl.mock.calls[0] as [string, { method: string; headers: Record<string, string>; body: string }];
    expect(url).toBe('http://localhost:3000/api/v1/desktop/runners');
    expect(init.method).toBe('POST');
    expect(init.headers.authorization).toBe('Bearer tok');
    expect(JSON.parse(init.body)).toEqual({ runnerId: 'r-1', deviceName: 'Mac', appVersion: '0.1.0', adapters: [] });
  });

  it('sends the heartbeat to its runner', async () => {
    const fetchImpl = fakeFetch({ status: 200, text: '{"stopJobIds":[]}' });
    const api = new RunnerApi('https://api.example.com', () => 'tok', { fetch: fetchImpl });
    expect((await api.heartbeat('r 1', { adapters: [] })).body).toEqual({ stopJobIds: [] });
    expect(fetchImpl.mock.calls[0][0]).toBe('https://api.example.com/api/v1/desktop/runners/r%201/heartbeat');
  });

  it('names the app, its version and the runner in the User-Agent, as the server reads them', async () => {
    const fetchImpl = fakeFetch({ status: 200, text: '{}' });
    const userAgent = desktopMarker(VERSION, RUNNER);
    await new RunnerApi('http://x', () => 'tok', { fetch: fetchImpl, userAgent }).heartbeat(RUNNER, { adapters: [] });
    const [, init] = fetchImpl.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(init.headers['user-agent']).toBe(userAgent);
    expect(parseMarker(init.headers['user-agent'])).toEqual({ version: VERSION, runnerId: RUNNER });
  });

  it("without a token it's a 401 and nothing is sent", async () => {
    const fetchImpl = fakeFetch({ status: 200, text: '' });
    const api = new RunnerApi('http://localhost:3000', () => null, { fetch: fetchImpl });
    expect(await api.heartbeat('r-1', { adapters: [] })).toEqual({ status: 401, body: null });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("no connection is Unreachable; an answer that isn't JSON has no body", async () => {
    await expect(new RunnerApi('http://x', () => 't', { fetch: fakeFetch(new TypeError('fetch failed')) }).heartbeat('r', { adapters: [] }))
      .rejects.toBeInstanceOf(Unreachable);
    expect(await new RunnerApi('http://x', () => 't', { fetch: fakeFetch({ status: 502, text: '<html>' }) }).heartbeat('r', { adapters: [] }))
      .toEqual({ status: 502, body: null });
  });

  it("turns the server's 426 for this version into UpdateRequiredError, and tells its listeners", async () => {
    const body = { code: 'DESKTOP_UPDATE_REQUIRED', params: { minimumVersion: '0.2.0', currentRelease: '0.2.1' } };
    const api = new RunnerApi('http://x', () => 't', { fetch: fakeFetch({ status: 426, text: JSON.stringify(body) }) });
    const heard: UpdateRequiredError[] = [];
    api.onUpdateRequired((required) => heard.push(required));
    const error = await api.nextJob('r', 25).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpdateRequiredError);
    expect(error).toMatchObject({ minimumVersion: '0.2.0', currentRelease: '0.2.1' });
    expect(heard).toEqual([error]);
  });
});

describe('updateRequired', () => {
  const reply = (status: number, body: unknown) => ({ status, body });

  it('reads the minimum version and the release to update to', () => {
    expect(updateRequired(reply(426, { code: 'DESKTOP_UPDATE_REQUIRED', params: { minimumVersion: '0.10.0', currentRelease: '0.10.2' } })))
      .toMatchObject({ minimumVersion: '0.10.0', currentRelease: '0.10.2' });
    expect(updateRequired(reply(426, { code: 'DESKTOP_UPDATE_REQUIRED', params: { minimumVersion: '0.2.0', currentRelease: 'latest' } })))
      .toMatchObject({ minimumVersion: '0.2.0', currentRelease: null });
  });

  it.each([
    ['another status', reply(400, { code: 'DESKTOP_UPDATE_REQUIRED', params: { minimumVersion: '0.2.0' } })],
    ['another code', reply(426, { code: 'SOMETHING_ELSE', params: { minimumVersion: '0.2.0' } })],
    ['no minimum', reply(426, { code: 'DESKTOP_UPDATE_REQUIRED', params: {} })],
    ['a minimum that is not a version', reply(426, { code: 'DESKTOP_UPDATE_REQUIRED', params: { minimumVersion: '<b>0.2</b>' } })],
    ['no body', reply(426, null)],
  ])('is not one with %s', (_label, answer) => {
    expect(updateRequired(answer)).toBeNull();
  });

  it('a 426 that is not one is an ordinary reply', async () => {
    const api = new RunnerApi('http://x', () => 't', { fetch: fakeFetch({ status: 426, text: '{"code":"OTHER"}' }) });
    expect(await api.heartbeat('r', { adapters: [] })).toEqual({ status: 426, body: { code: 'OTHER' } });
  });
});

describe('accountOrLocal (P-UA-41)', () => {
  it("asks our API while signed in, and the page's own API on this Mac otherwise", async () => {
    let signedIn = false;
    const cloud = { status: 200, body: { from: 'cloud' } };
    const api = { listConnectors: jest.fn(async () => cloud), listLocalServers: jest.fn(async () => cloud), reportLocalTools: jest.fn(async () => cloud) };
    const local = jest.fn(async (): Promise<ApiReply> => ({ status: 200, body: { from: 'mac' } }));
    const lists = accountOrLocal(api, local, () => signedIn);
    expect(await lists.listConnectors()).toEqual({ status: 200, body: { from: 'mac' } });
    await lists.listLocalServers();
    await lists.reportLocalTools('lms 1', [{ name: 'a' }]);
    expect(local.mock.calls).toEqual([['GET', '/api/v1/connectors'], ['GET', '/api/v1/local-mcp-servers'], ['PUT', '/api/v1/local-mcp-servers/lms%201/tools', { tools: [{ name: 'a' }] }]]);
    expect(api.listConnectors).not.toHaveBeenCalled();
    signedIn = true;
    expect(await lists.listConnectors()).toBe(cloud);
    await lists.reportLocalTools('lms_1', []);
    expect(api.reportLocalTools).toHaveBeenCalledWith('lms_1', []);
    expect(local).toHaveBeenCalledTimes(3);
  });
});
