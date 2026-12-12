import { FakeServer, STUB_TOKEN } from './fakeServer';

describe('FakeServer', () => {
  let server: FakeServer;
  beforeEach(async () => {
    server = await new FakeServer().start();
  });
  afterEach(() => server.stop());

  it('serves the stub page with its bearer call and outside link', async () => {
    const html = await (await fetch(`${server.url}/`)).text();
    expect(html).toContain('<title>Stub</title>');
    expect(html).toContain(`Bearer ${STUB_TOKEN}`);
    expect(html).toContain('id="external" href="https://example.com/outside"');
  });

  it('records each request with its method, path, headers and body', async () => {
    await fetch(`${server.url}/api/ping?x=1`, { headers: { 'user-agent': 'test-agent' } });
    server.route('POST /api/echo', (req) => ({ json: { got: req.body } }));
    const reply = await (await fetch(`${server.url}/api/echo`, { method: 'POST', body: 'hello' })).json();
    expect(reply).toEqual({ got: 'hello' });
    expect(server.requests.map((r) => `${r.method} ${r.path}`)).toEqual(['GET /api/ping', 'POST /api/echo']);
    expect(server.requests[0].headers['user-agent']).toBe('test-agent');
    expect(server.requestsTo('/api/echo')[0].body).toBe('hello');
  });

  it('answers 404 for a route it does not know', async () => {
    expect((await fetch(`${server.url}/nope`)).status).toBe(404);
  });

  it('fails the nth call to a path with a status', async () => {
    server.failWithStatus(2, 500, '/api/ping');
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await fetch(`${server.url}/api/ping`)).status);
    expect(statuses).toEqual([200, 500, 200]);
  });

  it('drops the connection on the nth call', async () => {
    server.dropConnection(1, '/api/ping');
    await expect(fetch(`${server.url}/api/ping`)).rejects.toThrow();
    expect((await fetch(`${server.url}/api/ping`)).status).toBe(200);
  });

  it('delays the nth call', async () => {
    server.delay(1, 300);
    const started = Date.now();
    await fetch(`${server.url}/api/ping`);
    expect(Date.now() - started).toBeGreaterThanOrEqual(280);
  });
});
