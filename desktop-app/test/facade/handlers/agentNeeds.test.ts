import { FORWARD_HEADER, FORWARD_STATUS, forward, isForward, needsServer, refuseServerNeed } from '../../../src/facade/handlers/agentNeeds';
import type { AgentSpec } from '../../../src/facade/handlers/agents';

const node = (nodeId: string, nodeType = 'CODING_AGENT'): AgentSpec['nodes'][number] => ({ nodeId, nodeType, name: nodeId, config: '{}' });

describe('what a turn needs the server for (UA-454)', () => {
  it('names the first thing: a step that isn\'t a coding step, then a remote connector, then an attachment', () => {
    expect(needsServer({ nodes: [node('a'), node('b')] })).toBeNull();
    expect(needsServer({ nodes: [node('a'), node('llm', 'LLM')] })).toBe('steps');
    expect(needsServer({ nodes: [node('m', 'MEMORY')] }, { mcpServers: [{ kind: 'connector', id: 'github' }] })).toBe('steps');
    expect(needsServer({ nodes: [node('a')] }, { mcpServers: [{ kind: 'local', id: 's1' }] })).toBeNull();
    expect(needsServer({ nodes: [node('a')] }, { mcpServers: [{ kind: 'local', id: 's1' }, { kind: 'connector', id: 'github' }], attachments: [{}] })).toBe('connectors');
    expect(needsServer({ nodes: [node('a')] }, { attachments: [{ attachmentId: 'x' }] })).toBe('attachments');
    expect(needsServer({ nodes: [node('a')] }, { mcpServers: null, attachments: null })).toBeNull();
  });

  it('refuses under local with 401 LOGIN_REQUIRED and under cached with 503 OFFLINE, as a done frame the page\'s readers both understand', async () => {
    const local = refuseServerNeed({ mode: 'local', user: { id: 'local', name: 'This Mac' } }, 'steps');
    expect(local.status).toBe(401);
    expect(local.headers.get('content-type')).toBe('application/json');
    const body = JSON.parse(await local.text());
    expect(body).toEqual({ t: 'done', status: 'error', m: 'Sign in to use this agent: it needs the account for steps.', c: 'LOGIN_REQUIRED', p: { feature: 'steps' }, error: body.m, code: 'LOGIN_REQUIRED', params: { feature: 'steps' } });
    const cached = refuseServerNeed({ mode: 'cached', user: { id: 'c1', name: 'Ada' } }, 'connectors');
    expect(cached.status).toBe(503);
    expect(JSON.parse(await cached.text())).toMatchObject({ c: 'OFFLINE', code: 'OFFLINE', p: { feature: 'connectors' }, m: "You're offline: this agent needs our server for connectors." });
  });

  it('marks a request the server is to answer with the FORWARD sentinel the facade core translates', () => {
    const sentinel = forward();
    expect(sentinel.status).toBe(FORWARD_STATUS);
    expect(FORWARD_STATUS).toBe(599);
    expect(sentinel.headers.get(FORWARD_HEADER)).toBe('1');
    expect(isForward(sentinel)).toBe(true);
    expect(isForward(new Response(null, { status: 599 }))).toBe(false);
    expect(isForward(new Response(null, { status: 200, headers: { [FORWARD_HEADER]: '1' } }))).toBe(false);
  });
});
