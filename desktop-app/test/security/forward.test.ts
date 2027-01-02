import fs from 'fs';
import path from 'path';
import { createFacade, FacadeOptions } from '../../src/facade/facade';
import { HandlerRegistry } from '../../src/facade/registry';
import { buildRoutes } from '../../src/facade/routes';
import { hostToken, HOST_TOKEN_MARKER, HostIdentity } from '../../src/facade/types';
import { APP_SCHEME_ORIGIN } from '../../src/main/config';
import { plant, scan } from '../helpers/secretScan';

/*
 * Security probes of forwarding (UA-465, probe 2): the account's token goes to the API origin
 * alone, a redirect elsewhere is never followed with it, and the page's marker never leaves the Mac.
 */

const API = 'https://api.example.test';
const SIGNED_IN: HostIdentity = { mode: 'signedIn', user: { id: 'cus_1', name: 'Ada' } };

interface Call { url: string; init: RequestInit; headers: Record<string, string> }

function setup(options: { identity?: HostIdentity; reply?: (call: Call) => Response; token?: string | null } = {}) {
  const calls: Call[] = [];
  const decoys = plant('token');
  const token = options.token === undefined ? decoys.token : options.token;
  const log = jest.fn();
  const fetch = jest.fn(async (url: string, init: RequestInit) => {
    const headers: Record<string, string> = {};
    (init.headers as Headers).forEach((value, name) => { headers[name] = value; });
    const call = { url, init, headers };
    calls.push(call);
    return options.reply?.(call) ?? new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } });
  });
  const facadeOptions: FacadeOptions = {
    routes: buildRoutes(),
    registry: new HandlerRegistry(),
    identity: () => options.identity ?? SIGNED_IN,
    token: async () => token,
    apiOrigin: API,
    online: () => true,
    reachesCloud: async () => true,
    fetch,
    userAgent: 'GenflowlyDesktop/0.0.0 runner/r',
    log,
  };
  return { facade: createFacade(facadeOptions), calls, fetch, log, decoys, token };
}

const pageRequest = (path: string, init: RequestInit & { marker?: boolean; account?: string } = {}) => {
  const headers = new Headers(init.headers ?? {});
  if (init.marker !== false) headers.set('authorization', `Bearer ${hostToken(init.account ?? SIGNED_IN.user.id)}`);
  headers.set('host', 'app');
  headers.set('origin', APP_SCHEME_ORIGIN);
  headers.set('referer', `${APP_SCHEME_ORIGIN}/settings`);
  return new Request(`${APP_SCHEME_ORIGIN}/api${path}`, { ...init, headers });
};

describe('a forwarded request (probe 2)', () => {
  it("carries the account's token to the API origin alone, with the page's marker and connection headers left behind", async () => {
    const t = setup();
    const response = await t.facade(pageRequest('/v1/instructions?scope=all', { headers: { 'x-page-header': 'kept', accept: 'application/json' } }));
    expect(response.status).toBe(200);
    expect(t.calls).toHaveLength(1);
    const [call] = t.calls;
    expect(call.url).toBe(`${API}/api/v1/instructions?scope=all`);
    expect(new URL(call.url).origin).toBe(API);
    expect(call.headers.authorization).toBe(`Bearer ${t.token}`);
    expect(call.headers['x-page-header']).toBe('kept');
    for (const dropped of ['host', 'origin', 'referer']) expect(call.headers[dropped]).toBeUndefined();
    expect(JSON.stringify(call.headers)).not.toContain(HOST_TOKEN_MARKER);
    expect(call.init.redirect).toBe('manual');
  });

  it('never follows a redirect: a 3xx to a second origin goes back to the page as it is, and the second origin is never called', async () => {
    const second = 'https://second.example.test';
    const t = setup({ reply: () => new Response(null, { status: 302, headers: { location: `${second}/api/v1/instructions` } }) });
    const response = await t.facade(pageRequest('/v1/instructions'));
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe(`${second}/api/v1/instructions`);
    expect(t.calls).toHaveLength(1);
    expect(t.calls.every((call) => new URL(call.url).origin === API)).toBe(true);
    expect(t.calls.some((call) => call.url.startsWith(second))).toBe(false);
  });

  it("never follows a same-origin redirect either: the body carries no token the browser could replay", async () => {
    const t = setup({ reply: (call) => (call.url.endsWith('/v1/memories') ? new Response(null, { status: 307, headers: { location: `${API}/api/v1/memories/all` } }) : new Response('{}')) });
    const response = await t.facade(pageRequest('/v1/memories', { method: 'POST', body: '{"a":1}' }));
    expect(response.status).toBe(307);
    expect(t.calls).toHaveLength(1);
    expect(await response.text()).not.toContain(t.token);
  });

  it("refuses a page that sends a real-looking Authorization instead of the marker, and forwards nothing", async () => {
    const t = setup();
    const planted = plant('page');
    const response = await t.facade(pageRequest('/v1/instructions', { marker: false, headers: { authorization: `Bearer ${planted.token}` } }));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code: 'INVALID_AUTHORIZATION' });
    expect(t.calls).toHaveLength(0);
  });

  it('sends no token on a public route, whatever the page sends', async () => {
    const t = setup();
    await t.facade(pageRequest('/v1/desktop/releases'));
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0].headers.authorization).toBeUndefined();
    expect(JSON.stringify(t.calls[0].headers)).not.toContain(HOST_TOKEN_MARKER);
  });

  it('forwards nothing as This Mac or with a cached account: no call leaves, with or without a token held', async () => {
    const local = setup({ identity: { mode: 'local', user: { id: 'local', name: 'This Mac' } }, token: null });
    expect((await local.facade(pageRequest('/v1/developer/api-keys', { account: 'local' }))).status).toBe(401);
    const cached = setup({ identity: { mode: 'cached', user: { id: 'cus_1', name: 'Ada' } } });
    expect((await cached.facade(pageRequest('/v1/developer/api-keys'))).status).toBe(503);
    expect([...local.calls, ...cached.calls]).toEqual([]);
  });

  it("the app gives the facade and its own calls the named account's token alone, never the one of whoever is signed in (UA-846)", () => {
    const main = fs.readFileSync(path.join(__dirname, '../../src/main/main.ts'), 'utf8');
    const facade = main.slice(main.indexOf('createFacade({'));
    expect(facade.slice(0, facade.indexOf('apiOrigin'))).toMatch(/token: \(account\) => who\.accountToken\(account\)/);
    const own = [...main.matchAll(/server(?:Get|Call)\(\{[^\n]*/g)].map(([line]) => line);
    expect(own.length).toBeGreaterThanOrEqual(2);
    for (const line of own) expect(line).toMatch(/token: \(account\) => identityService\.accountToken\(account\)/);
  });

  it('a call the app makes itself through the facade names the account in use, This Mac only without one (UA-846)', () => {
    const main = fs.readFileSync(path.join(__dirname, '../../src/main/main.ts'), 'utf8');
    expect(main).toMatch(/const callHeaders = \(\) => \(\{ authorization: `Bearer \$\{hostToken\(\(identity && partitionOf\(identity\.state\)\) \?\? LOCAL_PARTITION\)\}`/);
    const own = main.split(/(?:pageApi|\bapi)\(new Request\(/).slice(1);
    expect(own.length).toBeGreaterThanOrEqual(2);
    for (const call of own) expect(call.slice(0, call.indexOf('}));'))).toMatch(/\n\s+headers: callHeaders\(\),\n/);
    expect(main.match(/hostToken\(/g)).toHaveLength(1);
  });

  it("the facade's log names method, path, class and status, never the token, the marker or a body", async () => {
    const t = setup();
    await t.facade(pageRequest('/v1/instructions', { method: 'POST', body: JSON.stringify({ text: `use ${t.decoys.key}` }) }));
    const lines = JSON.stringify(t.log.mock.calls);
    expect(scan(t.decoys, { captures: { 'facade log': lines } })).toEqual([]);
    expect(lines).not.toContain(HOST_TOKEN_MARKER);
    expect(t.log).toHaveBeenCalledWith('facade', expect.objectContaining({ method: 'POST', path: '/v1/instructions', class: 'forward', status: 200 }));
  });
});
