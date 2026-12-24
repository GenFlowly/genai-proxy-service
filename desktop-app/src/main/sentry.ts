import * as Sentry from '@sentry/electron/main';
import type { CrashReporter } from './crashReports';

export interface SentryStart {
  /** The Mac project's DSN, from the build (build-target.json) or, unpackaged, GENFLOWLY_SENTRY_DSN. None: nothing starts. */
  dsn: string | null;
  release: string;
  environment: string;
  reporter: CrashReporter;
}

/**
 * @sentry/electron in the main process (UA-627), for errors and crashes only: the main process's uncaught errors and
 * rejections, and through the reporter the page's and the sidecar's events and processes that ended abnormally. No
 * minidumps (a crashed process's memory can hold a key), no sessions, traces, screenshots, network or console
 * breadcrumbs, local variables or source lines; no IPC or protocol for other pages. Every event passes the
 * reporter's beforeSend, which drops it while Send crash reports is off and scrubs it otherwise.
 */
export function startSentry(start: SentryStart): boolean {
  if (!start.dsn) return false;
  Sentry.init({
    dsn: start.dsn,
    release: start.release,
    environment: start.environment,
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: false,
      httpBodies: [],
      urlQueryParams: false,
      graphQL: { document: false, variables: false },
      genAI: { inputs: false, outputs: false },
      mcp: { inputs: false, outputs: false },
    },
    defaultIntegrations: false,
    integrations: [
      Sentry.onUncaughtExceptionIntegration(),
      Sentry.onUnhandledRejectionIntegration(),
      Sentry.linkedErrorsIntegration(),
      Sentry.electronContextIntegration(),
      Sentry.normalizePathsIntegration(),
    ],
    ipcMode: Sentry.IPCMode.Classic,
    getSessions: () => [],
    maxBreadcrumbs: 20,
    sendClientReports: false,
    beforeBreadcrumb: (crumb) => ({ type: crumb.type, category: crumb.category, level: crumb.level, timestamp: crumb.timestamp }),
    beforeSend: (event) => start.reporter.beforeSend(event) as typeof event | null,
  });
  return true;
}

/** The SDK's capture, for the reporter; a no-op until startSentry has run with a DSN. */
export const sentrySdk = { captureEvent: (event: Sentry.Event) => Sentry.captureEvent(event) };
