import type { Event } from '@sentry/core';
import { envelopeEvents, ScrubContext, scrubEvent } from './crashScrub';

/** The file the person's choice is kept in, as a JsonFile reads and writes it. */
export interface CrashReportsFile {
  read(): { on?: unknown };
  write(value: { on: boolean }): void;
}

/**
 * "Send crash reports" under Settings › Privacy (UA-627): on until the person turns it off. Read for every event,
 * so a change stops the next one; the sidecar is told at its next launch.
 */
export class CrashReportsSetting {
  constructor(private readonly file: CrashReportsFile) {}

  get on(): boolean {
    return this.file.read().on !== false;
  }

  set(on: boolean): boolean {
    this.file.write({ on });
    return on;
  }
}

/** Where a forwarded envelope came from, as its events are tagged. */
export type ReportSource = 'page' | 'sidecar';

/** Electron's process events this reports, by code: a renderer or a helper process that ended abnormally. */
export type ProcessGone = { kind: 'renderer' | 'child'; reason: string; exitCode: number; type?: string };

/** The part of the Sentry SDK the reporter drives; @sentry/electron/main's in the app, a capturing fake in tests. */
export interface CrashReportSdk {
  captureEvent(event: Event): string;
}

/** Bodies above this are dropped unread: an event is a few kilobytes. */
export const MAX_ENVELOPE_BYTES = 1_000_000;

const EXIT_REASONS = new Set(['abnormal-exit', 'crashed', 'killed', 'oom', 'launch-failed', 'integrity-failure', 'memory-eviction']);

/**
 * The app's one way out for crash reports. Its own errors come in through the SDK's integrations; the page's
 * and the sidecar's arrive as envelopes over the bridge and the host socket and are sent on as the app's events,
 * so one setting, one scrub and one transport cover the three.
 */
export class CrashReporter {
  constructor(private readonly deps: { sdk: CrashReportSdk; setting: CrashReportsSetting; context: () => ScrubContext }) {}

  /** The SDK's beforeSend: null while the setting is off, else the scrubbed event. */
  beforeSend(event: Event): Event | null {
    if (!this.deps.setting.on) return null;
    return scrubEvent(event, this.deps.context());
  }

  /** An envelope the page's or the sidecar's SDK made. Returns how many events went on. */
  forward(body: unknown, source: ReportSource): number {
    if (!this.deps.setting.on) return 0;
    const bytes = typeof body === 'string' ? Buffer.byteLength(body) : body instanceof Uint8Array ? body.byteLength : 0;
    if (bytes === 0 || bytes > MAX_ENVELOPE_BYTES) return 0;
    const events = envelopeEvents(body as string | Uint8Array);
    for (const event of events) this.deps.sdk.captureEvent({ ...event, tags: { ...event.tags, process: source } });
    return events.length;
  }

  /** A renderer or a helper process that ended abnormally, as a coded event: never its URL or its name. */
  processGone(gone: ProcessGone): void {
    if (!EXIT_REASONS.has(gone.reason)) return;
    this.deps.sdk.captureEvent({
      level: 'fatal',
      message: gone.kind === 'renderer' ? 'RENDERER_GONE' : 'CHILD_PROCESS_GONE',
      tags: { process: gone.kind === 'renderer' ? 'page' : gone.type ?? 'child', reason: gone.reason, exitCode: String(gone.exitCode) },
    });
  }

  /** The sidecar ended without being asked to: its exit code or signal, nothing it printed. */
  engineExited(code: number | null, signal: string | null): void {
    this.deps.sdk.captureEvent({ level: 'fatal', message: 'ENGINE_EXITED', tags: { process: 'sidecar', exitCode: String(code ?? ''), signal: signal ?? '' } });
  }
}
