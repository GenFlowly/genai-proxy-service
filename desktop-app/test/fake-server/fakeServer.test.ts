import { contract, contractJob, FakeServer, STUB_TOKEN } from './fakeServer';

describe('FakeServer', () => {
  let server: FakeServer;
  beforeEach(async () => {
    server = await new FakeServer().start();
  });
  afterEach(() => server.stop());

  it('serves the stub page with its bearer call and outside link', async () => {
    const html = await (await fetch(`${server.url}/`)).text();
    expect(html).toContain('<title>Stub</title>');
    expect(html).toContain("'Bearer ' + [\"stub\",\"token\",\"0123456789\"].join('-')");
    expect(html).not.toContain(STUB_TOKEN);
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

  it("answers the runner's registration and heartbeat in the contract's shapes, and records them", async () => {
    const register = contract('register.request.json');
    const reply = await (await fetch(`${server.url}/api/v1/desktop/runners`, { method: 'POST', body: JSON.stringify(register) })).json();
    expect(Object.keys(reply).sort()).toEqual(Object.keys(contract('runner.response.json')).sort());
    expect(reply.runnerId).toBe(register.runnerId);
    const beat = await fetch(`${server.url}/api/v1/desktop/runners/${register.runnerId}/heartbeat`, { method: 'POST', body: '{}' });
    expect(await beat.json()).toEqual({ stopJobIds: [] });
    const { registrations, heartbeats } = server.runnerCalls();
    expect(registrations).toHaveLength(1);
    expect(heartbeats.map((r) => r.params.runnerId)).toEqual([register.runnerId]);
  });

  it('hands a queued job to the next jobs/next call, and records when', async () => {
    const job = server.queueJob(contractJob({ jobId: 'job_claimed' }));
    const next = `${server.url}/api/v1/desktop/runners/r-1/jobs/next`;
    const before = Date.now();
    expect((await (await fetch(next)).json()).jobId).toBe('job_claimed');
    expect(job.status).toBe('running');
    expect(job.claimedAt).toBeGreaterThanOrEqual(before);
    expect(job.claimedAt).toBeLessThanOrEqual(Date.now());
    expect((await fetch(next)).status).toBe(204);
  });

  it("takes a running job's question, answers its long poll once answerQuestion is called, and withdraws it when the job ends (UA-480)", async () => {
    const job = server.queueJob(contractJob({ jobId: 'job_q' }));
    await fetch(`${server.url}/api/v1/desktop/runners/r1/jobs/next`);
    const asked = await fetch(`${server.url}/api/v1/desktop/runners/r1/jobs/job_q/questions`, { method: 'POST', body: JSON.stringify(contract('question.request.json')) });
    const askedBody = await asked.json();
    const { questionId, requestId } = askedBody;
    expect(Object.keys(askedBody).sort()).toEqual(Object.keys(contract('question.response.json')).sort());
    expect(requestId).toBe((contract('question.request.json').request as { request_id: string }).request_id);
    expect(job.questions.map((q) => q.status)).toEqual(['open']);
    const waiting = fetch(`${server.url}/api/v1/desktop/runners/r1/jobs/job_q/questions/${questionId}?wait=5`);
    await new Promise((resolve) => setTimeout(resolve, 100));
    server.answerQuestion(questionId, 'Blue', ['Blue']);
    const answer = await (await waiting).json();
    expect(Object.keys(answer).sort()).toEqual(Object.keys(contract('answer.response.json')).sort());
    expect(answer).toMatchObject({ questionId, reply: 'Blue', selections: ['Blue'] });
    const again = await fetch(`${server.url}/api/v1/desktop/runners/r1/jobs/job_q/questions`, { method: 'POST', body: JSON.stringify(contract('question.request.json')) });
    const second = (await again.json()).questionId;
    expect((await fetch(`${server.url}/api/v1/desktop/runners/r1/jobs/job_q/questions/${second}`)).status).toBe(204);
    server.stopJob('job_q');
    expect((await fetch(`${server.url}/api/v1/desktop/runners/r1/jobs/job_q/questions/${second}`)).status).toBe(410);
    expect((await fetch(`${server.url}/api/v1/desktop/runners/r1/jobs/job_q/questions`, { method: 'POST', body: JSON.stringify(contract('question.request.json')) })).status).toBe(409);
  });

  it("answers the MCP bridge in the contract's shapes for a running job, and records each call", async () => {
    const job = server.queueJob(contractJob({ jobId: 'job_bridge' }));
    const base = `${server.url}/api/v1/desktop/runners/r-1/jobs/job_bridge/mcp`;
    expect((await fetch(`${base}/tools`)).status).toBe(409);
    job.status = 'running';
    expect(await (await fetch(`${base}/tools`)).json()).toEqual(contract('mcp-tools.response.json'));
    const call = await fetch(`${base}/call`, { method: 'POST', body: JSON.stringify(contract('mcp-call.request.json')) });
    expect(await call.json()).toEqual(contract('mcp-call.response.json'));
    const refused = await fetch(`${base}/call`, { method: 'POST', body: JSON.stringify({ connector: 'mcp-slack', tool: 'post' }) });
    expect(refused.status).toBe(403);
    expect(job.mcpCalls.map((c) => c.connector)).toEqual(['mcp-github', 'mcp-slack']);
    expect((await fetch(`${server.url}/api/v1/desktop/runners/r-1/jobs/job_none/mcp/tools`)).status).toBe(404);
  });

  it('serves the update feed in Squirrel.Mac\'s JSON format once a release is published, and 404 before', async () => {
    const feedUrl = `${server.url}/api/v1/desktop/releases`;
    expect((await fetch(feedUrl)).status).toBe(404);
    server.publishRelease({ currentRelease: '0.2.1', minimumVersion: '0.2.0', notes: 'Faster runs.' });
    const feed = await (await fetch(feedUrl)).json();
    expect(feed).toMatchObject({ currentRelease: '0.2.1', minimumVersion: '0.2.0', releases: [{ version: '0.2.1', updateTo: { version: '0.2.1', name: 'Unbiase Code 0.2.1', notes: 'Faster runs.' } }] });
    expect(feed.releases[0].updateTo.url).toBe(`${server.url}/api/v1/desktop/releases/0.2.1/zip`);
    server.publishRelease({ currentRelease: '0.2.2' });
    expect(await (await fetch(feedUrl)).json()).not.toHaveProperty('minimumVersion');
    server.publishRelease(null);
    expect((await fetch(feedUrl)).status).toBe(404);
  });

  it("refuses every runner call with the server's 426 while an update is required, and nothing else", async () => {
    server.requireUpdate({ minimumVersion: '0.2.0', currentRelease: '0.2.1' });
    for (const [method, url] of [['POST', '/api/v1/desktop/runners'], ['POST', '/api/v1/desktop/runners/r-1/heartbeat'], ['GET', '/api/v1/desktop/runners/r-1/jobs/next']]) {
      const reply = await fetch(`${server.url}${url}`, { method, ...(method === 'POST' && { body: '{}' }) });
      expect(reply.status).toBe(426);
      expect(await reply.json()).toEqual({ code: 'DESKTOP_UPDATE_REQUIRED', params: { minimumVersion: '0.2.0', currentRelease: '0.2.1' } });
    }
    expect((await fetch(`${server.url}/api/ping`)).status).toBe(200);
    expect((await fetch(`${server.url}/api/v1/desktop/releases`)).status).toBe(404);
    server.requireUpdate(null);
    expect((await fetch(`${server.url}/api/v1/desktop/runners/r-1/heartbeat`, { method: 'POST', body: '{}' })).status).toBe(200);
  });

  it('matches :name segments, preferring an exact route', async () => {
    server.route('GET /api/items/:id', (req) => ({ json: { id: req.params.id } }));
    server.route('GET /api/items/special', () => ({ json: { special: true } }));
    expect(await (await fetch(`${server.url}/api/items/a%20b`)).json()).toEqual({ id: 'a b' });
    expect(await (await fetch(`${server.url}/api/items/special`)).json()).toEqual({ special: true });
    expect((await fetch(`${server.url}/api/items/a/b`)).status).toBe(404);
  });

  it('comes back on the same port after a stop', async () => {
    const port = server.port;
    await server.stop();
    await expect(fetch(`http://127.0.0.1:${port}/api/ping`)).rejects.toThrow();
    await server.start(port);
    expect((await fetch(`${server.url}/api/ping`)).status).toBe(200);
  });
});
