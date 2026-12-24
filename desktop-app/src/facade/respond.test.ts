import { badRequest, CONVERSATION_ID_HEADER, json, loginRequired, message, ndjson, noContent, notFound, notImplementedLocally, offline } from './respond';

describe('respond', () => {
  it('sends JSON the proxy’s way, uncached', async () => {
    const response = json({ a: 1 }, { headers: { [CONVERSATION_ID_HEADER]: 'c1' } });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('application/json; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('x-conversation-id')).toBe('c1');
    expect(await response.json()).toEqual({ a: 1 });
    expect(noContent().status).toBe(204);
  });

  it('writes the envelope the apps read: error, code, params; the facade’s codes with their English', async () => {
    expect(await loginRequired('steps').json()).toEqual({ error: 'Sign in to use steps.', code: 'LOGIN_REQUIRED', params: { feature: 'steps' } });
    expect(offline('sync').status).toBe(503);
    expect(await offline('sync').json()).toEqual({ error: "Unbiase AI can't be reached right now, and sync needs it.", code: 'OFFLINE', params: { feature: 'sync' } });
    expect(notImplementedLocally('x.y').status).toBe(501);
    expect(await notFound().json()).toEqual({ error: 'Not found.', code: 'NOT_FOUND' });
    expect(await badRequest('SPACE_INVALID', 'Unknown space.').json()).toEqual({ error: 'Unknown space.', code: 'SPACE_INVALID' });
    expect(await message(409, 'VERSION_CONFLICT', { expected: '3' }).json()).toEqual({ error: 'VERSION_CONFLICT', code: 'VERSION_CONFLICT', params: { expected: '3' } });
  });

  it('streams NDJSON frames one per line until closed, and knows when the reader left', async () => {
    const stream = ndjson({ [CONVERSATION_ID_HEADER]: 'c1' });
    stream.write({ t: 'delta', text: 'a' });
    stream.write({ t: 'done' });
    stream.close();
    stream.write({ t: 'late' });
    stream.close();
    expect(stream.response.headers.get('content-type')).toBe('application/x-ndjson; charset=utf-8');
    expect(stream.response.headers.get(CONVERSATION_ID_HEADER)).toBe('c1');
    expect(await stream.response.text()).toBe('{"t":"delta","text":"a"}\n{"t":"done"}\n');
    await stream.closed;
    const left = ndjson();
    await left.response.body!.cancel();
    await left.closed;
    left.write({ t: 'ignored' });
  });
});
