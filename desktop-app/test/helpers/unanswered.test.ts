import { CallRecord, recorded } from '../../src/main/callRecord';
import { unanswered } from './unanswered';

const call = (method: string, target: string, status = 200, code: string | null = null): CallRecord => ({ method, target, status, code });
const starting = (method: string, target: string) => call(method, target, 503, 'ENGINE_STARTING');

describe('what the offline suite takes for answered (UA-823)', () => {
  it('a read and the account call the engine was starting for, asked again and answered', () => {
    expect(unanswered([starting('GET', '/v1/conversations?space=chat'), starting('POST', '/v1/onboard'), call('POST', '/v1/onboard'), call('GET', '/v1/conversations?space=chat')], true)).toEqual([]);
  });

  it.each([
    ['one never asked again', [starting('GET', '/v1/projects')]],
    ['one answered before it was refused', [call('GET', '/v1/projects'), starting('GET', '/v1/projects')]],
    ['another query than the one answered', [starting('GET', '/v1/conversations?space=build'), call('GET', '/v1/conversations?space=chat')]],
    ['a change, answered later or not', [starting('POST', '/v1/projects'), call('POST', '/v1/projects')]],
    ['a removal', [starting('DELETE', '/v1/conversation/c-1'), call('DELETE', '/v1/conversation/c-1')]],
    ['a 503 for another reason', [call('GET', '/v1/projects', 503, 'ENGINE_FAILED'), call('GET', '/v1/projects')]],
    ['a 503 that says no reason', [call('GET', '/v1/projects', 503), call('GET', '/v1/projects')]],
    ['another refusal', [call('GET', '/v1/projects', 401, 'LOGIN_REQUIRED'), call('GET', '/v1/projects')]],
  ])('never %s', (_name, calls) => {
    expect(unanswered(calls, true)).toEqual([calls.find((one) => one.status >= 400)]);
  });

  it('nothing refused at all in a build without the engine', () => {
    expect(unanswered([starting('GET', '/v1/projects'), call('GET', '/v1/projects')], false)).toHaveLength(1);
  });

  it('a record holds the query and the code of a refusal, and leaves the answer to the page', async () => {
    const calls: CallRecord[] = [];
    const answers = [new Response('{"code":"ENGINE_STARTING"}', { status: 503 }), new Response('{"conversations":[]}'), new Response('no json', { status: 500 })];
    const api = recorded(async () => answers.shift()!, calls);
    const bodies = [];
    for (const [method, target] of [['GET', '/api/v1/conversations?space=chat'], ['GET', '/api/v1/conversations?space=chat'], ['POST', '/api/v1/projects']]) {
      bodies.push(await (await api(new Request(`unbiase-app://app${target}`, { method }))).text());
    }
    expect(bodies).toEqual(['{"code":"ENGINE_STARTING"}', '{"conversations":[]}', 'no json']);
    expect(calls).toEqual([
      call('GET', '/v1/conversations?space=chat', 503, 'ENGINE_STARTING'), call('GET', '/v1/conversations?space=chat'), call('POST', '/v1/projects', 500),
    ]);
  });
});
