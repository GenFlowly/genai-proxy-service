import { parseEnvelope } from '@sentry/core';
import type { Event } from '@sentry/core';
import { scrub } from '../runner/log';

/**
 * What a crash report may carry (I-9 rule 43, UA-627): what failed and where in our code, never what the person
 * was doing. Every event, the app's, the page's and the sidecar's, goes through scrubEvent before it leaves the Mac.
 *
 * - Kept: the error's type, its stack frames (file relative to the app, function, line), the level, the release
 *   and the tags we set, the os and runtime contexts.
 * - An error's text and a log message only when it is one of our message codes (`TOOL_CALL_DENIED`); the
 *   sidecar's log records keep the template it sent, without arguments.
 * - Dropped: request, user, host name, extras, breadcrumbs' messages and data, local variables, source lines,
 *   every other context.
 * - Every string left is scrubbed of the secrets the app holds and of key and token shapes, and paths under the
 *   app, the engine or the home folder are made relative.
 */
export interface ScrubContext {
  /** Folders whose paths are cut to what follows them: the app's resources, the engine's root. */
  roots: readonly string[];
  home: string;
  secrets: readonly (string | null | undefined)[];
  tags: Record<string, string>;
}

const CODE = /^[A-Z][A-Z0-9_]{2,63}$/;
const KEY_SHAPES = [
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bAKIA[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{20,}/g,
  /\b(?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*\S+/gi,
];
const KEPT_CONTEXTS = ['os', 'runtime', 'app', 'electron'];
const KEPT_TAGS = ['process', 'reason', 'exitCode', 'signal', 'component', 'engine'];
const KEPT_FRAME_KEYS = ['filename', 'module', 'function', 'lineno', 'colno', 'in_app'] as const;
const DROPPED = ['request', 'user', 'server_name', 'extra', 'modules', 'spans', 'threads', 'debug_meta', 'sdkProcessingMetadata', 'transaction'] as const;

export function cleanText(text: string, context: ScrubContext): string {
  let out = scrub(text, context.secrets);
  for (const shape of KEY_SHAPES) out = out.replace(shape, '[redacted]');
  for (const root of [...context.roots].sort((a, b) => b.length - a.length)) if (root) out = out.split(root.endsWith('/') ? root : `${root}/`).join('');
  if (context.home && context.home !== '/') out = out.split(context.home.endsWith('/') ? context.home : `${context.home}/`).join('~/');
  return out.replace(/^(?:file|app):\/\/\/?/, '');
}

function cleanDeep(value: unknown, context: ScrubContext): unknown {
  if (typeof value === 'string') return cleanText(value, context);
  if (Array.isArray(value)) return value.map((v) => cleanDeep(v, context));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanDeep(v, context)]));
  return value;
}

const codeOr = (text: unknown): string => (typeof text === 'string' && CODE.test(text.trim()) ? text.trim() : '');

/** The event as it may leave the Mac; null for anything that isn't an error (a transaction, a session, a check-in). */
export function scrubEvent(event: Event, context: ScrubContext): Event | null {
  if (event.type !== undefined) return null;
  const out: Record<string, unknown> = { ...event };
  for (const key of DROPPED) delete out[key];
  const contexts = (event.contexts ?? {}) as Record<string, Record<string, unknown> | undefined>;
  out.contexts = Object.fromEntries(KEPT_CONTEXTS.filter((k) => contexts[k]).map((k) => {
    const { name, version, build, kernel_version: kernel } = contexts[k] ?? {};
    return [k, { ...(name !== undefined && { name }), ...(version !== undefined && { version }), ...(build !== undefined && { build }), ...(kernel !== undefined && { kernel_version: kernel }) }];
  }));
  const tags = (event.tags ?? {}) as Record<string, unknown>;
  out.tags = { ...context.tags, ...Object.fromEntries(KEPT_TAGS.filter((k) => tags[k] !== undefined && tags[k] !== '').map((k) => [k, String(tags[k])])) };
  out.breadcrumbs = (event.breadcrumbs ?? []).map((crumb) => ({ type: crumb.type, category: crumb.category, level: crumb.level, timestamp: crumb.timestamp }));
  if (event.exception?.values) {
    out.exception = {
      values: event.exception.values.map((value) => ({
        type: value.type,
        value: codeOr(value.value),
        ...(value.mechanism && { mechanism: { type: value.mechanism.type, handled: value.mechanism.handled } }),
        ...(value.stacktrace?.frames && {
          stacktrace: { frames: value.stacktrace.frames.map((frame) => Object.fromEntries(KEPT_FRAME_KEYS.filter((k) => frame[k] !== undefined).map((k) => [k, frame[k]]))) },
        }),
      })),
    };
  }
  if (event.message !== undefined) out.message = codeOr(typeof event.message === 'string' ? event.message : '');
  // The sidecar sends a log record as its template alone (hosts/mac/crash_reports.py), which says where it failed.
  if (event.logentry) out.logentry = { message: event.platform === 'python' ? String(event.logentry.message ?? '').slice(0, 200) : codeOr(event.logentry.message) };
  return cleanDeep(out, context) as Event;
}

/** An item's payload as an event: an item with a `length` (as sentry-sdk writes them) comes back as its bytes. */
function payloadEvent(payload: unknown): Event | null {
  try {
    const value = payload instanceof Uint8Array ? JSON.parse(new TextDecoder().decode(payload)) : payload;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Event) : null;
  } catch {
    return null;
  }
}

/** The error events in an envelope another process made (the page's SDK, the sidecar's); anything else in it is dropped. */
export function envelopeEvents(body: string | Uint8Array): Event[] {
  try {
    const [, items] = parseEnvelope(body);
    return items.filter(([header]) => header.type === 'event').map(([, payload]) => payloadEvent(payload)).filter((event): event is Event => event !== null);
  } catch {
    return [];
  }
}
