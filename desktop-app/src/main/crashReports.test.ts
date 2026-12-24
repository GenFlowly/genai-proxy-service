import { createEnvelope, createStackParser, createTransport, Scope, serializeEnvelope } from '@sentry/core';
import type { Envelope, Event } from '@sentry/core';
import { nodeStackLineParser, ServerRuntimeClient } from '@sentry/core/server';
import os from 'os';
import path from 'path';
import { plant, scan } from '../../test/helpers/secretScan';
import { CrashReporter, CrashReportsSetting, MAX_ENVELOPE_BYTES } from './crashReports';
import { envelopeEvents, scrubEvent } from './crashScrub';

const APP_ROOT = path.join(os.homedir(), 'Applications', 'Unbiase Code.app', 'Contents', 'Resources', 'app.asar');
const PROJECT = path.join(os.homedir(), 'Projects', 'client-acme-merger');
const PROMPT = 'Draft the layoff memo for the Lisbon office';

function memoryFile(on?: boolean) {
  let value: { on?: unknown } = on === undefined ? {} : { on };
  return { read: () => value, write: (next: { on: boolean }) => { value = next; } };
}

function contextWith(secrets: string[]) {
  return () => ({ roots: [APP_ROOT], home: os.homedir(), secrets, tags: { app: '0.5.0', engine: '0.1.0', target: 'production' } });
}

/** What the page's or the sidecar's SDK would hand over: an error with the person's words and keys all through it. */
function plantedEvent(d: ReturnType<typeof plant>): Event {
  return {
    event_id: 'a'.repeat(32),
    level: 'error',
    server_name: 'Ana-MacBook-Pro',
    user: { id: 'user_123', email: 'ana@example.com' },
    request: { url: `unbiase-app://app/chat?prompt=${encodeURIComponent(PROMPT)}`, data: PROMPT, headers: { authorization: `Bearer ${d.token}` } },
    extra: { prompt: PROMPT, key: d.key },
    contexts: { device: { name: 'Ana-MacBook-Pro' }, os: { name: 'macOS', version: '15.2' }, culture: { timezone: 'Europe/Lisbon' } },
    breadcrumbs: [{ type: 'http', category: 'fetch', message: `POST /api/v1/generate ${PROMPT}`, data: { url: `https://api.openai.com/v1?key=${d.key}` }, timestamp: 1 }],
    message: `failed: ${PROMPT}`,
    logentry: { message: `could not open ${PROJECT}/notes.md`, params: [d.password] },
    exception: {
      values: [{
        type: 'TypeError',
        value: `Cannot send ${PROMPT} with ${d.key}`,
        mechanism: { type: 'onerror', handled: false, data: { url: PROJECT } },
        stacktrace: { frames: [{
          filename: `${APP_ROOT}/dist/main/main.js`, abs_path: `${APP_ROOT}/dist/main/main.js`, function: 'send', lineno: 12, colno: 3, in_app: true,
          vars: { key: d.key, prompt: PROMPT }, context_line: `const key = '${d.key}'`, pre_context: [PROMPT],
        }] },
      }],
    },
  };
}

describe('crash reports (UA-627)', () => {
  it('scrubs an event to its type and frames: no key, words of the person, path, host or id', () => {
    const d = plant('event');
    const out = scrubEvent(plantedEvent(d), contextWith([d.password])())!;
    const text = JSON.stringify(out);
    expect(scan(d, { captures: { event: text } })).toEqual([]);
    for (const leak of [PROMPT, 'Lisbon', PROJECT, os.homedir(), 'Ana-MacBook-Pro', 'user_123', 'ana@example.com', 'unbiase-app://']) expect(text).not.toContain(leak);
    expect(out.exception!.values![0]).toEqual({
      type: 'TypeError', value: '', mechanism: { type: 'onerror', handled: false },
      stacktrace: { frames: [{ filename: 'dist/main/main.js', function: 'send', lineno: 12, colno: 3, in_app: true }] },
    });
    expect(out.tags).toEqual({ app: '0.5.0', engine: '0.1.0', target: 'production' });
    expect(out.contexts).toEqual({ os: { name: 'macOS', version: '15.2' } });
    expect(out.breadcrumbs).toEqual([{ type: 'http', category: 'fetch', timestamp: 1 }]);
    expect(out.event_id).toBe('a'.repeat(32));
  });

  it('keeps an error text or a message only when it is one of our codes, and drops what is not an error', () => {
    const context = contextWith([])();
    expect(scrubEvent({ message: 'ENGINE_EXITED', exception: { values: [{ type: 'CodedError', value: 'TOOL_CALL_DENIED' }] } }, context)).toMatchObject({
      message: 'ENGINE_EXITED', exception: { values: [{ type: 'CodedError', value: 'TOOL_CALL_DENIED' }] },
    });
    expect(scrubEvent({ type: 'transaction' }, context)).toBeNull();
  });

  it('reads only the error events of an envelope, and nothing of a broken one', () => {
    const event = { event_id: 'b'.repeat(32), level: 'error' as const };
    const body = serializeEnvelope(createEnvelope<Envelope>({ event_id: event.event_id }, [
      [{ type: 'event' }, event],
      [{ type: 'attachment', filename: 'memory.dmp', length: 4 }, 'MDMP'],
    ] as unknown as Envelope[1]));
    expect(envelopeEvents(body)).toEqual([event]);
    expect(envelopeEvents('not an envelope')).toEqual([]);
  });

  it("sends the app's, the page's and the sidecar's errors through one capturing transport, clean, and none once it is off", async () => {
    const d = plant('pipeline');
    const sent: string[] = [];
    const setting = new CrashReportsSetting(memoryFile());
    const holder: { reporter: CrashReporter | null } = { reporter: null };
    const client = new ServerRuntimeClient({
      dsn: 'http://public@127.0.0.1:9/1',
      integrations: [],
      stackParser: createStackParser(nodeStackLineParser()),
      transport: (options) => createTransport(options, async (request) => {
        sent.push(typeof request.body === 'string' ? request.body : Buffer.from(request.body).toString('utf8'));
        return { statusCode: 200 };
      }),
      beforeSend: (event) => holder.reporter!.beforeSend(event) as typeof event | null,
      platform: 'node',
    });
    const scope = new Scope();
    scope.setClient(client);
    client.init();
    const reporter = new CrashReporter({ sdk: { captureEvent: (event) => scope.captureEvent(event) }, setting, context: contextWith([d.password]) });
    holder.reporter = reporter;

    expect(setting.on).toBe(true);
    scope.captureException(new Error(`main failed on ${PROMPT} with ${d.key}`));
    const pageEnvelope = serializeEnvelope(createEnvelope({}, [[{ type: 'event' }, plantedEvent(d)]])) as string;
    expect(reporter.forward(pageEnvelope, 'page')).toBe(1);
    const sidecarEvent = JSON.stringify({ ...plantedEvent(d), event_id: 'c'.repeat(32), platform: 'python', logger: 'streaming', logentry: { message: 'Stream: unhandled exception — %s' } });
    const sidecarEnvelope = `{"event_id":"${'c'.repeat(32)}"}\n{"type":"event","content_type":"application/json","length":${Buffer.byteLength(sidecarEvent)}}\n${sidecarEvent}\n`;
    expect(reporter.forward(Buffer.from(sidecarEnvelope), 'sidecar')).toBe(1);
    reporter.processGone({ kind: 'renderer', reason: 'crashed', exitCode: 11 });
    reporter.processGone({ kind: 'renderer', reason: 'clean-exit', exitCode: 0 });
    reporter.engineExited(null, 'SIGKILL');
    await client.flush(2_000);

    const events = sent.flatMap((body) => envelopeEvents(body));
    expect(events.map((e) => e.tags?.process ?? e.message)).toEqual([undefined, 'page', 'sidecar', 'page', 'sidecar']);
    expect(events.map((e) => e.message ?? null)).toEqual([null, '', '', 'RENDERER_GONE', 'ENGINE_EXITED']);
    expect(events[3].tags).toMatchObject({ reason: 'crashed', exitCode: '11' });
    expect(events[4].tags).toMatchObject({ signal: 'SIGKILL' });
    expect(events[2]).toMatchObject({ platform: 'python', logger: 'streaming', logentry: { message: 'Stream: unhandled exception — %s' }, exception: { values: [{ type: 'TypeError', value: '' }] } });
    expect(events[1].logentry).toEqual({ message: '' });
    const all = sent.join('\n');
    expect(scan(d, { captures: { transport: all } })).toEqual([]);
    for (const leak of [PROMPT, PROJECT, os.homedir(), 'Ana-MacBook-Pro', 'ana@example.com']) expect(all).not.toContain(leak);

    sent.length = 0;
    setting.set(false);
    scope.captureException(new Error('after the switch'));
    expect(reporter.forward(pageEnvelope, 'page')).toBe(0);
    reporter.engineExited(70, null);
    await client.flush(2_000);
    expect(sent).toEqual([]);
    expect(reporter.forward('x'.repeat(MAX_ENVELOPE_BYTES + 1), 'page')).toBe(0);
  });

  it('is on until the person turns it off, and keeps the choice', () => {
    const file = memoryFile();
    const setting = new CrashReportsSetting(file);
    expect(setting.on).toBe(true);
    expect(setting.set(false)).toBe(false);
    expect(new CrashReportsSetting(file).on).toBe(false);
    expect(new CrashReportsSetting(memoryFile(true)).on).toBe(true);
  });
});
