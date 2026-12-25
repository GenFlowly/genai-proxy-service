import type { WebPreferences } from 'electron';
import { APP_SCHEME } from './config';

/**
 * Every window's page: no Node, isolated and sandboxed. The main window adds only the preload that
 * gives our site the Settings bridge (bridge.ts); the small windows of our own get none.
 */
export const WEB_PREFERENCES: Readonly<WebPreferences> = Object.freeze({
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  contextIsolation: true,
  sandbox: true,
  webSecurity: true,
  allowRunningInsecureContent: false,
  navigateOnDragDrop: false,
  webviewTag: false,
});

/**
 * A URL's origin as our lists spell it. The URL parser gives the app's own scheme, like any
 * scheme it doesn't know, the origin "null", so that one is put together from its parts.
 */
export function originOf(url: URL): string {
  return url.protocol === `${APP_SCHEME}:` ? `${url.protocol}//${url.host}` : url.origin;
}

/** Web pages on our origins, and the page on the app's own scheme. */
export function isAllowedUrl(rawUrl: string, allowedOrigins: readonly string[]): boolean {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return false;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:' && url.protocol !== `${APP_SCHEME}:`) return false;
  return allowedOrigins.includes(originOf(url));
}

/** Links handed to the default browser: web pages and email only, never files or scripts. */
export function canOpenOutside(rawUrl: string): boolean {
  try {
    return ['https:', 'http:', 'mailto:'].includes(new URL(rawUrl).protocol);
  } catch {
    return false;
  }
}

export interface ExternalOpener {
  openExternal(url: string): Promise<void> | void;
}

export function openOutside(url: string, opener: ExternalOpener): void {
  if (canOpenOutside(url)) void opener.openExternal(url);
}

interface NavigationEvent {
  preventDefault(): void;
  url?: string;
  isMainFrame?: boolean;
}

/** The parts of WebContents the guard uses, so tests can pass a fake. */
export interface GuardedContents {
  on(event: 'will-navigate', listener: (event: NavigationEvent, url: string) => void): unknown;
  on(event: 'will-redirect', listener: (event: NavigationEvent, url: string) => void): unknown;
  on(event: 'will-attach-webview', listener: (event: NavigationEvent) => void): unknown;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
}

/**
 * Takes over a navigation or new window the page starts, such as a sign-in that goes through the
 * browser. True when it did, so the window stays where it is.
 */
export type NavigationTakeover = (url: string) => boolean;

/**
 * Keeps the window on our origins. Any other link, any server redirect elsewhere, and every new
 * window the page asks for, opens in the default browser instead.
 */
export function guardNavigation(
  contents: GuardedContents,
  allowedOrigins: readonly string[],
  opener: ExternalOpener,
  takeOver: NavigationTakeover = () => false,
): void {
  const keepOnOrigins = (event: NavigationEvent, url: string) => {
    if (event.isMainFrame === false) return;
    const target = event.url ?? url;
    if (isAllowedUrl(target, allowedOrigins)) return;
    event.preventDefault();
    openOutside(target, opener);
  };
  contents.on('will-navigate', (event, url) => {
    if (event.isMainFrame !== false && takeOver(event.url ?? url)) {
      event.preventDefault();
      return;
    }
    keepOnOrigins(event, url);
  });
  contents.on('will-redirect', keepOnOrigins);
  contents.setWindowOpenHandler(({ url }) => {
    if (!takeOver(url)) openOutside(url, opener);
    return { action: 'deny' };
  });
  contents.on('will-attach-webview', (event) => event.preventDefault());
}

/** What the web app asks for: the clipboard, full screen, the microphone for voice, and notifications. */
const ALLOWED_PERMISSIONS = new Set([
  'clipboard-read',
  'clipboard-sanitized-write',
  'fullscreen',
  'media',
  'notifications',
]);

/**
 * Grants the few permissions the web app uses, and only to the app's own origins (`appOrigins`, never
 * a sign-in page the window may show, UA-711); `denied` names ones refused this run (hidden mode's
 * notifications).
 */
export function permissionHandler(appOrigins: readonly string[], denied: readonly string[] = []) {
  return (
    webContents: { getURL(): string } | null,
    permission: string,
    callback: (granted: boolean) => void,
    details?: { requestingUrl?: string },
  ): void => {
    const origin = details?.requestingUrl ?? webContents?.getURL() ?? '';
    callback(ALLOWED_PERMISSIONS.has(permission) && !denied.includes(permission) && isAllowedUrl(origin, appOrigins));
  };
}

/** The parts of a webRequest's details the app scheme guard reads. */
export interface SchemeRequestDetails {
  url: string;
  resourceType: string;
  /** The window the request came from; absent for a request with no window behind it, such as a service worker's. */
  webContentsId?: number;
  frame?: { url: string; parent: unknown } | null;
}

/**
 * Whether a request to the app scheme may be answered (UA-465). Electron hands the scheme's handler
 * no Origin, Referer or Sec-Fetch header and lets a page on any origin read the answer, so the
 * requests are checked where their origin is known: the session's webRequest, before the handler.
 * The main window may navigate to the scheme, and its top frame on our origin may ask anything.
 * Everything else is refused: another window or frame, and a request with no window behind it (the
 * scheme allows no service worker, so the page never makes one; a worker of another origin would).
 */
export function appSchemeRequestAllowed(details: SchemeRequestDetails, mainContentsId: number | null, appOrigins: readonly string[]): boolean {
  if (details.webContentsId === undefined || mainContentsId === null || details.webContentsId !== mainContentsId) return false;
  if (details.resourceType === 'mainFrame') return true;
  const frame = details.frame;
  return !!frame && frame.parent === null && isAllowedUrl(frame.url, appOrigins);
}

/** The webRequest pattern the guard watches: the app scheme and nothing else. */
export const APP_SCHEME_REQUESTS = `${APP_SCHEME}://*/*`;

/** The part of a session the guard uses, so tests can pass a fake. */
export interface SchemeGuardSession {
  webRequest: {
    onBeforeRequest(filter: { urls: string[] }, listener: (details: SchemeRequestDetails, callback: (response: { cancel?: boolean }) => void) => void): void;
  };
}

/** Refuses every request to the app scheme that appSchemeRequestAllowed doesn't allow; `refused` hears each one. */
export function guardAppScheme(
  session: SchemeGuardSession,
  mainContentsId: () => number | null,
  appOrigins: readonly string[],
  refused: (details: SchemeRequestDetails) => void = () => undefined,
): void {
  session.webRequest.onBeforeRequest({ urls: [APP_SCHEME_REQUESTS] }, (details, callback) => {
    const allowed = appSchemeRequestAllowed(details, mainContentsId(), appOrigins);
    if (!allowed) refused(details);
    callback({ cancel: !allowed });
  });
}
