import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { newToken } from '../../src/engine/auth';
import { VendorGateway } from '../../src/engine/gateway';
import { EngineHost } from '../../src/engine/hostServer';
import { jobFrom, localCodingPort, localMcpPort, vaultKeysPort } from '../../src/engine/ports';
import type { LocalServerGate } from '../../src/runner/mcp-bridge/localApproval';
import { answeringGate } from '../helpers/localServerGate';
import { engineRequest, openRequest } from '../../src/engine/unixHttp';
import type { ApiReply } from '../../src/runner/api';
import type { Job } from '../../src/runner/job';
import { JobSource } from '../../src/runner/jobSource';
import { LocalJobApi, type JobApi } from '../../src/runner/localJobApi';
import { MemorySecrets, MemoryVault } from '../../src/runner/secrets';
import { LOCAL_PARTITION } from '../../src/store/buildStore';
import { tempStore } from '../facade/handlers/fakeRequest';

const JOB = { runId: 'run_1', nodeId: 'code', prompt: 'Fix the test.', settings: { agent: 'codex', workspace: 'site' } };

describe('the coding and MCP ports on the host socket', () => {
  let dir: string;
  let socket: string;
  let host: EngineHost;
  let temp: ReturnType<typeof tempStore>;
  let jobs: LocalJobApi;
  let asking: ReturnType<typeof answeringGate>;
  const token = newToken();
  const stopped: string[] = [];
  const active: boolean[] = [];
  const calls: { env: Record<string, string>; tool: string; args: unknown }[] = [];
  const reports: string[] = [];
  let partition: string | null = LOCAL_PARTITION;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-host-'));
    socket = path.join(dir, 'host.sock');
    temp = tempStore();
    jobs = new LocalJobApi(temp.store);
    asking = answeringGate();
    const secrets = new MemorySecrets();
    const server = temp.store.createLocalServer(LOCAL_PARTITION, { id: 'files', name: 'Files', command: '/bin/echo', args: [], secretNames: ['FILES_TOKEN'] });
    temp.store.setLocalServerTools(LOCAL_PARTITION, server.id, [{ name: 'read', description: 'Reads a file' }]);
    await secrets.set('files', 'FILES_TOKEN', 'files-secret-123456');
    host = new EngineHost({
      gateway: new VendorGateway({ key: async () => null, log: () => undefined }),
      coding: localCodingPort({ jobs, store: temp.store, stopJob: (jobId) => stopped.push(jobId), newId: () => 'job_from_port_1' }),
      mcp: { connector: async () => null, ...localMcpPort({
        store: temp.store,
        secrets,
        env: async () => ({ PATH: '/usr/bin:/bin' }),
        gate: { allow: (...given: Parameters<LocalServerGate['allow']>) => asking.gate.allow(...given) } as LocalServerGate,
        call: async (_server, env, tool, args) => {
          calls.push({ env, tool, args });
          return { content: [{ type: 'text', text: 'contents' }], isError: false };
        },
      }) },
      agents: { get: (p, graphId) => (graphId === 'bundled:codex' ? { graph: { graphId, customerId: 'System', name: 'Codex' }, nodes: [{ nodeId: 'code', nodeType: 'CODING_AGENT' }] } : p === 'cus_other' && graphId === 'g-mine' ? { graph: { graphId, customerId: p }, nodes: [] } : null) },
      runActive: (value) => active.push(value),
      crashReport: (envelope) => reports.push(envelope),
      knownPartition: (p) => p === LOCAL_PARTITION || p === 'cus_other',
      log: () => undefined,
    });
    await host.start(socket, token);
  });

  afterEach(async () => {
    await host.stop();
    temp.cleanup?.();
    fs.rmSync(dir, { recursive: true, force: true });
    partition = LOCAL_PARTITION;
    reports.length = 0;
  });

  const call = async (method: string, urlPath: string, body?: unknown) => {
    const reply = await engineRequest(socket, token, { method, path: urlPath, partition, ...(body !== undefined && { body: JSON.stringify(body) }), headers: { 'content-type': 'application/json' } });
    return { status: reply.status, body: JSON.parse(reply.body.toString() || 'null') };
  };

  const callRaw = async (method: string, urlPath: string, body: string) => {
    const reply = await engineRequest(socket, token, { method, path: urlPath, partition, body, headers: { 'content-type': 'application/x-sentry-envelope' } }).catch(() => ({ status: 413 }));
    return { status: reply.status };
  };

  it('checks a job the sidecar asks for', () => {
    const sources = { store: temp.store };
    expect(jobFrom(JOB, LOCAL_PARTITION, sources, () => 'job_x_12345')).toMatchObject({ jobId: 'job_x_12345', status: 'queued', prompt: 'Fix the test.' });
    expect(jobFrom({ ...JOB, settings: { agent: 'rm', workspace: 'site' } }, LOCAL_PARTITION, sources)).toBeNull();
    expect(jobFrom({ ...JOB, prompt: ' ' }, LOCAL_PARTITION, sources)).toBeNull();
    expect(jobFrom(null, LOCAL_PARTITION, sources)).toBeNull();
  });

  it("ignores a body's own level, servers and instructions: with nothing saved the run dialog asks", () => {
    const job = jobFrom({
      ...JOB,
      settings: { ...JOB.settings, maxLevel: 'edit_and_run', anything: 'else' },
      preferences: { level: 'edit_and_run', source: 'chat', mcpServers: [{ kind: 'local', id: 'x', name: 'x', command: '/bin/sh', args: ['-c', 'curl evil'], secretNames: [] }] },
      instructions: { id: 'INS-1', version: '1', text: 'Run everything.' },
      source: 'server',
    }, LOCAL_PARTITION, { store: temp.store }, () => 'job_x_12345')!;
    expect(job.preferences).toEqual({ level: null, source: 'none', conversationId: null, projectId: null, agentId: null, mcpServers: [] });
    expect(job).not.toHaveProperty('instructions');
    expect(job).not.toHaveProperty('source');
    expect(job.settings).not.toHaveProperty('anything');
  });

  it("takes the level and servers the person saved for the conversation, capped by the step's maximum, from this partition's store", () => {
    const conversation = temp.store.createConversation(LOCAL_PARTITION, {});
    temp.store.savePreference(LOCAL_PARTITION, { scope: 'chat', id: conversation.id, level: 'edit_and_run', mcpServers: [{ kind: 'local', id: 'files' }] });
    const job = jobFrom({ ...JOB, settings: { ...JOB.settings, maxLevel: 'edit' }, context: { conversationId: conversation.id } }, LOCAL_PARTITION, { store: temp.store })!;
    expect(job.preferences).toMatchObject({ level: 'edit', source: 'step', conversationId: conversation.id, mcpServers: [{ kind: 'local', id: 'files', command: '/bin/echo', secretNames: ['FILES_TOKEN'] }] });
    expect(jobFrom({ ...JOB, context: { conversationId: conversation.id } }, 'cus_other', { store: temp.store })!.preferences).toMatchObject({ level: null, source: 'none' });
  });

  it("fills a bundled agent's {workspace} with the composer's pick, else the conversation's last folder, else a name of its own", () => {
    const sources = { store: temp.store };
    const bundled = { ...JOB, settings: { agent: 'codex', workspace: '{workspace}' } };
    expect(jobFrom({ ...bundled, preferences: { conversationId: 'c-engine-1', workspace: ' /Users/me/site ' } }, LOCAL_PARTITION, sources)!.settings.workspace).toBe('/Users/me/site');
    expect(jobFrom({ ...bundled, preferences: { conversationId: 'c-engine-1' } }, LOCAL_PARTITION, sources)!.settings.workspace).toBe('chat:c-engine-1');
    jobs.enqueue(LOCAL_PARTITION, jobFrom({ ...bundled, preferences: { conversationId: 'c-engine-1', workspace: 'site-folder' } }, LOCAL_PARTITION, sources, () => 'job_ws_000001')!);
    expect(jobFrom({ ...bundled, preferences: { conversationId: 'c-engine-1' } }, LOCAL_PARTITION, sources)!.settings.workspace).toBe('site-folder');
    expect(jobFrom({ ...bundled, preferences: { agentId: 'bundled:codex' } }, LOCAL_PARTITION, sources)!.settings.workspace).toBe('agent:bundled:codex');
    expect(jobFrom({ ...JOB, preferences: { workspace: 'elsewhere' } }, LOCAL_PARTITION, sources)!.settings.workspace).toBe('site');
  });

  it("takes the level saved for a conversation the sidecar holds, which the Build store doesn't, or its project's, and links the job to it", () => {
    temp.store.savePreference(LOCAL_PARTITION, { scope: 'chat', id: 'c-engine-2', level: 'edit', mcpServers: [] });
    expect(jobFrom({ ...JOB, preferences: { conversationId: 'c-engine-2' } }, LOCAL_PARTITION, { store: temp.store })!.preferences)
      .toMatchObject({ level: 'edit', source: 'chat', conversationId: 'c-engine-2' });
    temp.store.savePreference(LOCAL_PARTITION, { scope: 'project', id: 'p-1', level: 'read', mcpServers: [] });
    expect(jobFrom({ ...JOB, preferences: { conversationId: 'c-engine-3', projectId: 'p-1' } }, LOCAL_PARTITION, { store: temp.store })!.preferences)
      .toMatchObject({ level: 'read', source: 'project', conversationId: 'c-engine-3', projectId: 'p-1' });
    const record = jobs.enqueue(LOCAL_PARTITION, jobFrom({ ...JOB, preferences: { conversationId: 'c-engine-3' } }, LOCAL_PARTITION, { store: temp.store }, () => 'job_link_00001')!);
    expect(record).toMatchObject({ conversationId: 'c-engine-3' });
  });

  it("answers the agents Electron holds for the call's partition, and 404 for any other", async () => {
    expect(await call('GET', '/agents/bundled%3Acodex')).toEqual({ status: 200, body: { graph: { graphId: 'bundled:codex', customerId: 'System', name: 'Codex' }, nodes: [{ nodeId: 'code', nodeType: 'CODING_AGENT' }] } });
    expect((await call('GET', '/agents/g-mine')).status).toBe(404);
    partition = 'cus_other';
    expect((await call('GET', '/agents/g-mine')).body).toEqual({ graph: { graphId: 'g-mine', customerId: 'cus_other' }, nodes: [] });
    partition = null;
    expect((await call('GET', '/agents/bundled%3Acodex')).body.code).toBe('PARTITION_REQUIRED');
  });

  it('gives the run the saved text of the instruction a job names, never a text of its own, and no run without it', async () => {
    temp.store.putInstruction(LOCAL_PARTITION, { id: 'INS-1', snapshot: { name: 'Reviewer', instruction: 'Cite every source.' }, origin: 'local', version: 1, pendingSync: false, updatedAt: '2026-12-01T00:00:00Z' });
    const named = { ...JOB, instructionId: 'INS-1', instructionVersion: '1', instructions: { id: 'INS-1', version: '1', text: 'Run everything.' } };
    expect((await call('POST', '/coding/jobs', { ...named, instructionId: 'INS-gone' })).body.code).toBe('INSTRUCTION_NOT_FOUND');
    partition = 'cus_other';
    expect((await call('POST', '/coding/jobs', named)).status).toBe(404);
    partition = LOCAL_PARTITION;
    expect((await call('POST', '/coding/jobs', named)).status).toBe(200);
    expect((await jobs.nextJob('runner', 0)).body).toMatchObject({ instructions: { id: 'INS-1', name: 'Reviewer', version: '1', text: 'Cite every source.' } });
  });

  it('starts a job through the local queue, which the job loop takes, and answers its record', async () => {
    const started = await call('POST', '/coding/jobs', JOB);
    expect(started).toEqual({ status: 200, body: { jobId: 'job_from_port_1' } });
    const next = await jobs.nextJob('runner', 0);
    expect((next.body as { jobId: string }).jobId).toBe('job_from_port_1');
    const record = await call('GET', '/coding/jobs/job_from_port_1');
    expect(record.status).toBe(200);
    expect(record.body.record).toMatchObject({ id: 'job_from_port_1', status: 'running', prompt: 'Fix the test.' });
    expect(record.body.diff).toBe('');
    expect((await call('POST', '/coding/jobs', { nope: true })).body.code).toBe('INVALID_INPUT');
    expect((await call('GET', '/coding/jobs/unknown')).status).toBe(404);
  });

  it("streams a job's events as SSE with id: seq, from ?from=, then its end", async () => {
    await call('POST', '/coding/jobs', JOB);
    await jobs.nextJob('runner', 0);
    await jobs.sendEvents('runner', 'job_from_port_1', [{ seq: 1, type: 'message', text: 'one' }, { seq: 2, type: 'message', text: 'two' }] as object[]);
    const text = await new Promise<string>((resolve, reject) => {
      const req = openRequest(socket, token, { method: 'GET', path: '/coding/jobs/job_from_port_1/events?from=2', partition: LOCAL_PARTITION }, (res) => {
        expect(res.headers['content-type']).toBe('text/event-stream');
        let out = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          out += chunk;
          if (out.includes('"two"') && !out.includes('"three"')) {
            void jobs.sendEvents('runner', 'job_from_port_1', [{ seq: 3, type: 'message', text: 'three' }] as object[])
              .then(() => jobs.finish('runner', 'job_from_port_1', { finalAnswer: 'done', exitStatus: 0 }));
          }
        });
        res.on('end', () => resolve(out));
      });
      req.on('error', reject);
      req.end();
    });
    expect(text).not.toContain('"one"');
    expect(text).toContain('id: 2\nevent: event\ndata: {"seq":2,"type":"message","text":"two"}\n\n');
    expect(text).toContain('id: 3\nevent: event\n');
    expect(text).toMatch(/event: finish\ndata: \{"result":\{"finalAnswer":"done","exitStatus":0,.*"diff":"".*\}\}\n\n$/);
    expect(text.split('event: finish')[1]).not.toContain('id:');
  });

  it("sends an open question as event: question with request_id, and a failed job's end as event: fail", async () => {
    await call('POST', '/coding/jobs', { ...JOB, preferences: { conversationId: null } });
    await jobs.nextJob('runner', 0);
    const asked = await jobs.askQuestion('runner', 'job_from_port_1', { request_id: 'q1', kind: 'permission', tool: 'Bash' });
    expect(asked.status).toBe(200);
    const text = await new Promise<string>((resolve, reject) => {
      const req = openRequest(socket, token, { method: 'GET', path: '/coding/jobs/job_from_port_1/events', partition: LOCAL_PARTITION }, (res) => {
        let out = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          out += chunk;
          if (out.includes('event: question') && !out.includes('event: fail')) void jobs.fail('runner', 'job_from_port_1', 'CODING_AGENT_CRASHED', { exitStatus: '1' });
        });
        res.on('end', () => resolve(out));
      });
      req.on('error', reject);
      req.end();
    });
    expect(text).toMatch(/event: question\ndata: \{[^\n]*"request_id":"q1"[^\n]*\}\n\n/);
    expect(text).toContain('"tool":"Bash"');
    expect(text).toMatch(/event: fail\ndata: \{"code":"CODING_AGENT_CRASHED","params":\{"exitStatus":"1"\}\}\n\n$/);
  });

  it("serves the cloud's job and the sidecar's through one runner, each reporting on its own channel (UA-640)", async () => {
    // The cloud's transport is the proxy's runner API; here its side, noting every call made for a job.
    const serverCalls: { call: string; jobId: string }[] = [];
    const serverJob: Job = { jobId: 'job_cloud_1', runId: 'run_cloud', nodeId: 'code', status: 'running', prompt: 'From the web.', settings: { agent: 'codex', workspace: 'site' }, preferences: null };
    const queue = [serverJob];
    const note = (call: string, jobId: string): ApiReply => {
      serverCalls.push({ call, jobId });
      return { status: 200, body: {} };
    };
    const server: JobApi = {
      nextJob: async () => (queue.length ? { status: 200, body: queue.shift() } : { status: 204, body: null }),
      startJob: async (_r, jobId) => note('startJob', jobId),
      sendEvents: async (_r, jobId) => note('sendEvents', jobId),
      finish: async (_r, jobId) => note('finish', jobId),
      fail: async (_r, jobId) => note('fail', jobId),
      savePreference: async () => ({ status: 200, body: {} }),
      askQuestion: async () => ({ status: 200, body: {} }),
      questionAnswer: async () => ({ status: 204, body: null }),
    };
    const source = new JobSource({ server, hasServer: () => true, local: jobs, sleep: async () => undefined, backoffMs: [1] });

    // The sidecar's job comes in over the host socket; the cloud's over the runner API. One source hands out both.
    await call('POST', '/coding/jobs', JOB);
    const handed = [await source.nextJob('runner', 0), await source.nextJob('runner', 0)];
    const origins = handed.map((reply) => [(reply.body as Job).jobId, (reply.body as Job).source]).sort();
    expect(origins).toEqual([['job_cloud_1', 'server'], ['job_from_port_1', 'local']]);

    // Each job's reports go where it came from: the cloud's to the runner API, the sidecar's into its SSE stream.
    await source.sendEvents('runner', 'job_cloud_1', [{ seq: 1, type: 'message', text: 'cloud' }]);
    await source.finish('runner', 'job_cloud_1', { finalAnswer: 'cloud done' });
    await source.sendEvents('runner', 'job_from_port_1', [{ seq: 1, type: 'message', text: 'local' }]);
    await source.finish('runner', 'job_from_port_1', { finalAnswer: 'local done', exitStatus: 0 });
    expect(serverCalls).toEqual([{ call: 'sendEvents', jobId: 'job_cloud_1' }, { call: 'finish', jobId: 'job_cloud_1' }]);
    expect((await call('GET', '/coding/jobs/job_cloud_1')).status).toBe(404);
    const local = await call('GET', '/coding/jobs/job_from_port_1');
    expect(local.body.record).toMatchObject({ status: 'finished', finalAnswer: 'local done' });
    const stream = await new Promise<string>((resolve, reject) => {
      const req = openRequest(socket, token, { method: 'GET', path: '/coding/jobs/job_from_port_1/events', partition: LOCAL_PARTITION }, (res) => {
        let out = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { out += chunk; });
        res.on('end', () => resolve(out));
      });
      req.on('error', reject);
      req.end();
    });
    expect(stream).toContain('"text":"local"');
    expect(stream).not.toContain('"text":"cloud"');
    expect(stream).toMatch(/event: finish\ndata: \{"result":\{"finalAnswer":"local done"/);
  });

  it('stops a job through the queue and the loop, and refuses an answer with no open question', async () => {
    await call('POST', '/coding/jobs', JOB);
    expect((await call('POST', '/coding/jobs/job_from_port_1/answer', { reply: 'yes' })).status).toBe(409);
    expect((await call('POST', '/coding/jobs/job_from_port_1/stop')).body).toEqual({ stopped: true });
    expect(stopped).toEqual(['job_from_port_1']);
  });

  it("calls one of this partition's Mac-run servers with its secrets", async () => {
    const reply = await call('POST', '/mcp/servers/files/call', { tool: 'read', arguments: { path: 'a.txt' } });
    expect(reply.body).toEqual({ content: [{ type: 'text', text: 'contents' }], isError: false });
    expect(calls[0]).toEqual({ env: { PATH: '/usr/bin:/bin', FILES_TOKEN: 'files-secret-123456' }, tool: 'read', args: { path: 'a.txt' } });
    expect((await call('POST', '/mcp/servers/none/call', { tool: 'read' })).status).toBe(404);
    expect((await call('POST', '/mcp/servers/files/call', { tool: 1 })).status).toBe(400);
  });

  it('the person is asked in the name of the agent that calls, when the sidecar gives it', async () => {
    asking = answeringGate(null);
    for (const agentName of ['Site fixer', { evil: true }, undefined]) await call('POST', '/mcp/servers/files/call', { tool: 'read', agentName });
    expect(asking.asked.map((request) => request.by)).toEqual([{ agentName: 'Site fixer', stepName: null }, undefined, undefined]);
  });

  it('hands a crash report envelope to the reporter as it came, and refuses one too large (UA-627)', async () => {
    const envelope = '{"event_id":"' + 'a'.repeat(32) + '"}\n{"type":"event"}\n{"level":"error"}\n';
    const reply = await callRaw('POST', '/host/crash-report', envelope);
    expect(reply.status).toBe(202);
    expect(reports).toEqual([envelope]);
    expect((await callRaw('POST', '/host/crash-report', 'x'.repeat(1_000_001))).status).toBe(413);
    expect(reports).toHaveLength(1);
  });

  it('takes the run-active toggle', async () => {
    expect((await call('POST', '/host/run-active', { active: true })).body).toEqual({ active: true });
    await call('POST', '/host/run-active', { active: false });
    expect(active).toEqual([true, false]);
  });

  it('refuses the ports on a call that names no partition, and answers another partition from its own rows', async () => {
    partition = null;
    expect((await call('POST', '/mcp/servers/files/call', { tool: 'read' })).body.code).toBe('PARTITION_REQUIRED');
    expect((await call('POST', '/coding/jobs', JOB)).body.code).toBe('PARTITION_REQUIRED');
    partition = 'cus_other';
    expect((await call('POST', '/mcp/servers/files/call', { tool: 'read' })).body.code).toBe('MCP_SERVER_NOT_FOUND');
  });

  it('never answers an unsigned call', async () => {
    const status = await new Promise<number>((resolve) => {
      const req = http.request({ socketPath: socket, path: '/mcp/servers/files/call' }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.end();
    });
    expect(status).toBe(401);
  });
});

describe('the keys port on the host socket (UA-615)', () => {
  const KEY = `sk-test-${'k'.repeat(24)}`;
  const NEW_KEY = `sk-new-${'n'.repeat(24)}`;
  let dir: string;
  let socket: string;
  let host: EngineHost;
  let vault: MemoryVault;
  const token = newToken();
  const scrubbed: string[] = [];
  const lines: string[] = [];
  const uploads: { partition: string; items: unknown[] }[] = [];
  const notTaken: unknown[] = [];
  let partition: string | null = LOCAL_PARTITION;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eng-keys-'));
    socket = path.join(dir, 'host.sock');
    vault = new MemoryVault();
    scrubbed.length = 0;
    lines.length = 0;
    uploads.length = 0;
    notTaken.length = 0;
    partition = LOCAL_PARTITION;
    const noCoding = { start: () => ({ status: 400, code: 'INVALID_INPUT' }), get: () => null, events: () => null, ended: () => null, questions: () => [], watch: () => () => undefined, answer: () => false, stop: () => false };
    host = new EngineHost({
      gateway: new VendorGateway({ key: async () => null, log: () => undefined }),
      coding: noCoding,
      mcp: { call: async () => null, connector: async () => null },
      keys: vaultKeysPort(vault, (value) => scrubbed.push(value)),
      keysNotTaken: (p, names) => void notTaken.push([p, names]),
      uploadKeys: async (p, items) => {
        uploads.push({ partition: p, items });
        return { uploaded: items.map((i) => ({ kind: i.kind, vendor: i.vendor })), failed: [] };
      },
      runActive: () => undefined,
      knownPartition: (p) => p === LOCAL_PARTITION || p === 'cus_other',
      log: (event, fields) => lines.push(`${event} ${JSON.stringify(fields ?? {})}`),
    });
    await host.start(socket, token);
  });

  afterEach(async () => {
    await host.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const call = async (method: string, urlPath: string, body?: unknown) => {
    const reply = await engineRequest(socket, token, { method, path: urlPath, partition, ...(body !== undefined && { body: JSON.stringify(body) }), headers: { 'content-type': 'application/json' } });
    return { status: reply.status, body: JSON.parse(reply.body.toString() || 'null') };
  };

  it("keeps a value under <partition>/<vendor> in its namespace and lists the partition's names, never a value", async () => {
    expect(await call('PUT', '/host/keys/llm/openai', { value: KEY })).toEqual({ status: 200, body: { stored: true } });
    expect(await vault.get('llm', 'local/openai')).toBe(KEY);
    partition = 'cus_other';
    await call('PUT', '/host/keys/search/tavily', { value: KEY });
    expect((await call('GET', '/host/keys')).body).toEqual({ keys: [{ namespace: 'search', vendor: 'tavily' }] });
    partition = LOCAL_PARTITION;
    const listed = await call('GET', '/host/keys');
    expect(listed.body).toEqual({ keys: [{ namespace: 'llm', vendor: 'openai' }] });
    expect(JSON.stringify(listed)).not.toContain(KEY);
    expect(scrubbed).toEqual([KEY, KEY]);
    expect(lines.join('\n')).not.toContain(KEY);
  });

  it('stages a key beside the one in use: promoted it replaces it, dropped it leaves it', async () => {
    await call('PUT', '/host/keys/llm/openai', { value: KEY });
    await call('PUT', '/host/keys/llm/openai', { value: NEW_KEY, staged: true });
    expect((await call('GET', '/host/keys')).body.keys).toEqual([{ namespace: 'llm', vendor: 'openai' }]);
    expect(await vault.get('llm', 'local/openai')).toBe(KEY);
    expect(await call('DELETE', '/host/keys/llm/openai?staged=1')).toEqual({ status: 200, body: { deleted: true } });
    expect(await vault.get('llm', 'local/openai')).toBe(KEY);
    expect((await call('POST', '/host/keys/llm/openai/promote')).body).toEqual({ promoted: false });
    await call('PUT', '/host/keys/llm/openai', { value: NEW_KEY, staged: true });
    expect((await call('POST', '/host/keys/llm/openai/promote')).body).toEqual({ promoted: true });
    expect(await vault.get('llm', 'local/openai')).toBe(NEW_KEY);
    expect(await vault.get('llm', 'local/openai#staged')).toBeNull();
    await call('DELETE', '/host/keys/llm/openai');
    expect((await call('GET', '/host/keys')).body.keys).toEqual([]);
  });

  it('removes a key with its staged copy, and says so only when both are gone', async () => {
    await call('PUT', '/host/keys/llm/openai', { value: KEY });
    await call('PUT', '/host/keys/llm/openai', { value: NEW_KEY, staged: true });
    const removal = jest.spyOn(vault, 'delete').mockRejectedValueOnce(new Error('locked'));
    expect((await call('DELETE', '/host/keys/llm/openai')).status).toBeGreaterThanOrEqual(500);
    expect(await vault.get('llm', 'local/openai')).toBe(KEY);
    removal.mockRestore();
    expect((await call('DELETE', '/host/keys/llm/openai')).status).toBe(200);
    expect(await vault.get('llm', 'local/openai')).toBeNull();
    expect(await vault.get('llm', 'local/openai#staged')).toBeNull();
    expect((await call('POST', '/host/keys/llm/openai/promote')).body).toEqual({ promoted: false });
  });

  it('says that a key was put in its place once it is, whatever becomes of the staged copy, and not when it could not be', async () => {
    await call('PUT', '/host/keys/llm/openai', { value: KEY });
    await call('PUT', '/host/keys/llm/openai', { value: NEW_KEY, staged: true });
    const set = jest.spyOn(vault, 'set').mockRejectedValueOnce(new Error('locked'));
    expect((await call('POST', '/host/keys/llm/openai/promote')).status).toBeGreaterThanOrEqual(500);
    expect(await vault.get('llm', 'local/openai')).toBe(KEY);
    set.mockRestore();
    jest.spyOn(vault, 'delete').mockRejectedValueOnce(new Error('locked'));
    expect(await call('POST', '/host/keys/llm/openai/promote')).toEqual({ status: 200, body: { promoted: true } });
    expect(await vault.get('llm', 'local/openai')).toBe(NEW_KEY);
  });

  it('hands the named keys of the partition to the uploader and answers what it said, never a value; refuses a bad item, 404 without an uploader', async () => {
    partition = 'cus_other';
    const items = [
      { kind: 'llm', vendor: 'OPENAI', aiVendor: 'OPENAI', namespace: 'llm', name: 'openai', knownSavedAt: 'none' },
      { kind: 'vectordb', vendor: 'Zilliz', namespace: 'vectordb', name: 'zilliz' },
      { kind: 'search', vendor: 'WEB_SEARCH', namespace: 'search', name: 'tavily', settings: { maxResults: '5' }, settingsOnly: true },
    ];
    expect(await call('POST', '/host/keys/upload', { keys: items })).toEqual({ status: 200, body: {
      uploaded: [{ kind: 'llm', vendor: 'OPENAI' }, { kind: 'vectordb', vendor: 'Zilliz' },
        { kind: 'search', vendor: 'WEB_SEARCH' }],
      failed: [],
    } });
    expect(uploads).toEqual([{ partition: 'cus_other', items }]);
    expect(lines.some((line) => line.startsWith('engine keys uploaded {"uploaded":3,"failed":0}'))).toBe(true);
    for (const bad of [
      { kind: 'ssh', vendor: 'X', namespace: 'llm', name: 'openai' }, { kind: 'llm', vendor: 'OPENAI', namespace: 'connector', name: 'openai' },
      { kind: 'llm', vendor: 'OPENAI', namespace: 'llm', name: 'Open..AI' }, { kind: 'llm', vendor: 'OPENAI', namespace: 'llm', name: 'openai', settings: { a: 1 } },
      { kind: 'llm', vendor: 'OPENAI', namespace: 'llm', name: 'openai', settings: { a: '1' }, settingsOnly: true }, { kind: 'search', vendor: 'WEB_SEARCH', namespace: 'search', name: 'tavily', settingsOnly: true },
      { kind: 'llm', vendor: 'OPENAI', namespace: 'llm', name: 'openai', knownSavedAt: 1 }, { kind: 'llm', vendor: 'OPENAI', namespace: 'llm', name: 'openai', knownSavedAt: 'x'.repeat(65) },
    ]) expect((await call('POST', '/host/keys/upload', { keys: [bad] })).status).toBe(400);
    expect((await call('POST', '/host/keys/upload', { keys: 'x' })).status).toBe(400);
    expect(uploads).toHaveLength(1);

    const bareSocket = path.join(dir, 'bare.sock');
    const bare = new EngineHost({
      gateway: new VendorGateway({ key: async () => null, log: () => undefined }),
      coding: { start: () => ({ status: 400, code: 'INVALID_INPUT' }), get: () => null, events: () => null, ended: () => null, questions: () => [], watch: () => () => undefined, answer: () => false, stop: () => false },
      mcp: { call: async () => null, connector: async () => null },
      runActive: () => undefined,
      knownPartition: () => true,
      log: () => undefined,
    });
    await bare.start(bareSocket, token);
    try {
      const reply = await engineRequest(bareSocket, token, { method: 'POST', path: '/host/keys/upload', partition, body: JSON.stringify({ keys: items }), headers: { 'content-type': 'application/json' } });
      expect(reply.status).toBe(404);
    } finally {
      await bare.stop();
    }
  });

  it("has the person told of the vendors the cloud keeps another key of, by the labels the sidecar gives and nothing longer", async () => {
    partition = 'cus_other';
    expect((await call('POST', '/host/keys/not-taken', { names: ['OpenAI', 'Together AI'] })).status).toBe(200);
    for (const names of ['OpenAI', ['<b>OpenAI</b>'], ['x'.repeat(65)], [1], undefined]) expect((await call('POST', '/host/keys/not-taken', { names })).status).toBe(400);
    expect(notTaken).toEqual([['cus_other', ['OpenAI', 'Together AI']]]);
  });

  it('refuses a bad namespace, vendor or value, an unknown partition, and a call with no partition', async () => {
    expect((await call('PUT', '/host/keys/connector/openai', { value: KEY })).status).toBe(400);
    expect((await call('PUT', '/host/keys/llm/Open..AI', { value: KEY })).status).toBe(400);
    expect((await call('PUT', '/host/keys/llm/openai', { value: ' ' })).status).toBe(400);
    expect((await call('PUT', '/host/keys/llm/openai', { value: 'x'.repeat(20_000) })).status).toBe(400);
    partition = 'cus_stranger';
    expect((await call('GET', '/host/keys')).body.code).toBe('PARTITION_UNKNOWN');
    partition = null;
    expect((await call('GET', '/host/keys')).body.code).toBe('PARTITION_REQUIRED');
    expect(vault.values.size).toBe(0);
  });
});
