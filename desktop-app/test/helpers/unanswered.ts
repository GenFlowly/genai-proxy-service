import type { CallRecord } from '../../src/main/callRecord';

/** Whether the page asks a call again by itself while the engine starts: a read, or the account call made at each launch. */
const repeats = ({ method, target }: CallRecord) => method === 'GET' || (method === 'POST' && target === '/v1/onboard');

/**
 * The calls that got no answer. With the engine, one refused with ENGINE_STARTING counts as answered
 * when the page repeats such a call and the same one, query and all, was answered later; a change
 * refused, or anything refused for another reason, never does.
 */
export function unanswered(calls: readonly CallRecord[], withEngine: boolean): CallRecord[] {
  const later = (call: CallRecord, at: number) => calls.slice(at + 1).some((next) => next.method === call.method && next.target === call.target && next.status < 400);
  return calls.filter((call, at) => call.status >= 400
    && !(withEngine && call.status === 503 && call.code === 'ENGINE_STARTING' && repeats(call) && later(call, at)));
}
