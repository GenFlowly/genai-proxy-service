import { ApiReply, Unreachable } from './api';
import { EventSender, EventsRejected, heldBy, inFolder, JobEnded, ServerEvent, toServerEvent } from './events';

/** A server that keeps each sequence number once, as the real one does (retrieval coding_jobs). */
function server() {
  const stored: ServerEvent[] = [];
  const calls: number[][] = [];
  const faults: (ApiReply | Error)[] = [];
  const send = jest.fn(async (events: ServerEvent[]): Promise<ApiReply> => {
    calls.push(events.map((e) => e.seq));
    const fault = faults.shift();
    if (fault instanceof Error) throw fault;
    if (fault) return fault;
    const last = stored.length;
    if (events[0].seq > last + 1) return { status: 409, body: { code: 'DESKTOP_EVENTS_GAP', params: { expectedSeq: String(last + 1) } } };
    for (const event of events) if (event.seq === stored.length + 1) stored.push(event);
    return { status: 200, body: { lastSeq: stored.length, accepted: events.length } };
  });
  return { stored, calls, faults, send };
}

const message = (text: string) => ({ type: 'message' as const, text });

describe('EventSender', () => {
  const quick = { sleep: async () => undefined, batchSize: 3 };

  it('numbers events from 1 with no gaps, and sends them in small batches', async () => {
    const s = server();
    const sender = new EventSender({ send: s.send, ...quick });
    for (let i = 1; i <= 7; i++) sender.push(message(`m${i}`));
    await sender.flush();
    expect(s.stored.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(s.calls).toEqual([[1, 2, 3], [4, 5, 6], [7]]);
    expect(sender.lastConfirmed).toBe(7);
  });

  it('after a 500 on a batch, sends that batch again, and the server keeps each event once', async () => {
    const s = server();
    const sender = new EventSender({ send: s.send, ...quick });
    for (let i = 1; i <= 5; i++) sender.push(message(`m${i}`));
    s.faults.push({ status: 500, body: null });
    await sender.flush();
    expect(s.calls[0]).toEqual(s.calls[1]);
    expect(s.stored.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
  });

  it('after a dropped connection, carries on from the last number the server confirmed', async () => {
    const s = server();
    const sender = new EventSender({ send: s.send, ...quick });
    for (let i = 1; i <= 3; i++) sender.push(message(`m${i}`));
    await sender.flush();
    for (let i = 4; i <= 6; i++) sender.push(message(`m${i}`));
    s.faults.push(new Unreachable('no connection'));
    await sender.flush();
    expect(s.calls).toEqual([[1, 2, 3], [4, 5, 6], [4, 5, 6]]);
    expect(s.stored.map((e) => e.text)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
  });

  it('when the server says it is missing events, resends from the number it asks for', async () => {
    const s = server();
    const sender = new EventSender({ send: s.send, ...quick });
    for (let i = 1; i <= 3; i++) sender.push(message(`m${i}`));
    s.faults.push({ status: 200, body: { lastSeq: 3 } });
    await sender.flush();
    for (let i = 4; i <= 5; i++) sender.push(message(`m${i}`));
    await sender.flush();
    expect(s.stored.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(s.calls).toEqual([[1, 2, 3], [4, 5], [1, 2, 3], [4, 5]]);
  });

  it('an event pushed while a send is ending is still sent, without another push', async () => {
    const s = server();
    const sender = new EventSender({ send: s.send, ...quick });
    sender.push(message('m1'));
    const first = sender.flush();
    await Promise.resolve();
    await Promise.resolve();
    sender.push(message('m2'));
    await Promise.all([first, sender.flush()]);
    expect(s.stored.map((e) => e.text)).toEqual(['m1', 'm2']);
  });

  it('gives up when the server keeps asking for the batch it was just sent', async () => {
    const s = server();
    const sender = new EventSender({ send: s.send, ...quick });
    sender.push(message('m1'));
    s.faults.push({ status: 409, body: { code: 'DESKTOP_EVENTS_GAP', params: { expectedSeq: '1' } } });
    await expect(sender.flush()).rejects.toBeInstanceOf(EventsRejected);
  });

  it('stops when the job has ended on the server', async () => {
    const s = server();
    const sender = new EventSender({ send: s.send, ...quick });
    sender.push(message('m1'));
    s.faults.push({ status: 409, body: { code: 'DESKTOP_JOB_NOT_RUNNING', params: { status: 'stopped' } } });
    await expect(sender.flush()).rejects.toBeInstanceOf(JobEnded);
  });

  it('backs off 0.5, 1, 2 … up to 10 s between attempts', async () => {
    const waits: number[] = [];
    const s = server();
    const sender = new EventSender({ send: s.send, batchSize: 3, sleep: async (ms) => void waits.push(ms) });
    sender.push(message('m1'));
    for (let i = 0; i < 7; i++) s.faults.push(new Unreachable('down'));
    await sender.flush();
    expect(waits).toEqual([500, 1000, 2000, 4000, 8000, 10000, 10000]);
  });
});

describe('inFolder', () => {
  it('names a file inside the workspace folder relative to it, and leaves anything else as it is', () => {
    expect(inFolder({ type: 'file_edit', path: '/Users/a/site/src/app.ts' }, '/Users/a/site')).toEqual({ type: 'file_edit', path: 'src/app.ts' });
    expect(inFolder({ type: 'file_read', path: '/Users/a/other/x.ts' }, '/Users/a/site')).toEqual({ type: 'file_read', path: '/Users/a/other/x.ts' });
    expect(inFolder({ type: 'file_read', path: '/Users/a/site' }, '/Users/a/site')).toEqual({ type: 'file_read', path: '/Users/a/site' });
    expect(inFolder({ type: 'message', text: 'hi' }, '/Users/a/site')).toEqual({ type: 'message', text: 'hi' });
  });
});

describe('toServerEvent', () => {
  it('puts each of our events in the server shape', () => {
    expect(toServerEvent({ type: 'command', status: 'finished', id: 't', command: 'npm test', exitCode: 1, output: 'boom' }))
      .toEqual({ type: 'command', status: 'finished', command: 'npm test', exitCode: 1, text: 'boom' });
    expect(toServerEvent({ type: 'command', status: 'refused', id: 't', command: 'ls', text: 'no Bash' }))
      .toEqual({ type: 'command', status: 'refused', command: 'ls', text: 'no Bash' });
    expect(toServerEvent({ type: 'command', status: 'started', id: 't', command: 'ls' })).toEqual({ type: 'command', status: 'started', command: 'ls' });
    expect(toServerEvent({ type: 'file_edit', path: '/x/README.md' })).toEqual({ type: 'file_edit', path: '/x/README.md' });
    expect(toServerEvent({ type: 'tool', status: 'used', tool: 'Grep', text: 'TODO' })).toEqual({ type: 'tool', tool: 'Grep', status: 'used', text: 'TODO' });
    expect(toServerEvent({ type: 'error', code: 'CODING_AGENT_FAILED', text: 'x' })).toEqual({ type: 'error', status: 'CODING_AGENT_FAILED', text: 'x' });
    expect(toServerEvent({ type: 'usage', inputTokens: 6, outputTokens: 630, cacheReadTokens: 17297, cacheWriteTokens: 9395, costUsd: 0.0024 }))
      .toEqual({ type: 'usage', text: '26698 tokens in, 630 out, $0.0024' });
    expect(toServerEvent({ type: 'final', text: 'Done.', isError: false })).toEqual({ type: 'final', text: 'Done.', status: 'ok' });
    expect(toServerEvent({ type: 'message', text: 'Hi.' })).toEqual({ type: 'message', text: 'Hi.' });
    expect(toServerEvent({ type: 'message', text: 'B is left out.', code: 'LOCAL_MCP_SERVER_KEY_READABLE', params: { name: 'B' } }))
      .toEqual({ type: 'message', text: 'B is left out.', code: 'LOCAL_MCP_SERVER_KEY_READABLE', params: { name: 'B' } });
  });
});

/**
 * UA-984: what a run sends and reads through the agent's own connection (Slack through Claude Code, say) stays on this Mac.
 * The event the cloud and the sync get carries the call's name, outcome and time only; the run's record keeps the rest.
 */
describe('a call through the agent\'s own connection', () => {
  const ours = new Set(['unbiase', 'lms_1']);
  const call = (server: string) => ({ type: 'mcp_call' as const, status: 'used' as const, server, tool: 'search_messages', arguments: '{"query":"MARKER-ARG"}', text: 'MARKER-RESULT', durationMs: 12 });

  it('leaves the Mac without what it sent or read', () => {
    const sent = toServerEvent(heldBy(call('plugin:slack:slack'), ours));
    expect(sent).toEqual({ type: 'tool', tool: 'search_messages', status: 'used', server: 'plugin:slack:slack', arguments: '', durationMs: 12, onThisMacOnly: true });
    expect(JSON.stringify(sent)).not.toMatch(/MARKER/);
  });

  it('is told apart from the run\'s own servers, whose calls go as before', () => {
    expect(heldBy(call('plugin:slack:slack'), ours)).toMatchObject({ agentHeld: true });
    for (const server of ours) {
      expect(heldBy(call(server), ours)).not.toHaveProperty('agentHeld');
      expect(toServerEvent(heldBy(call(server), ours))).toMatchObject({ arguments: '{"query":"MARKER-ARG"}', text: 'MARKER-RESULT' });
    }
  });

  it('leaves every other kind of event as it is', () => {
    const message = { type: 'message' as const, text: 'hi' };
    expect(heldBy(message, ours)).toBe(message);
  });
});
