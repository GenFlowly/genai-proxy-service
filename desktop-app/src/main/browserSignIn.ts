import http from 'http';
import { APP_NAME } from './config';
import { dataPage, simplePage } from './page';
import { ExternalOpener, openOutside } from './security';

/** The one-time return page the browser comes back to: this Mac only, with a port the web app names. */
export const CALLBACK_HOST = '127.0.0.1';
export const CALLBACK_PATH = '/callback';
/** How long a sign-in waits for the browser to come back. */
export const SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;
/** What the return passes on to the web app; anything else in it is dropped. */
const RETURN_PARAMS = ['code', 'state', 'error', 'error_description'];

export interface SignInRequest {
  authorizeUrl: string;
  port: number;
  state: string;
}

/**
 * A sign-in the web app started in the Mac app: our Auth0's /authorize, asking for a code, with a
 * state, and returning to the return page on this Mac. Anything else is an ordinary navigation.
 */
export function parseSignInRequest(rawUrl: string, signInOrigin: string): SignInRequest | null {
  let url: URL;
  let back: URL;
  try {
    url = new URL(rawUrl);
    back = new URL(url.searchParams.get('redirect_uri') ?? '');
  } catch {
    return null;
  }
  const state = url.searchParams.get('state');
  if (url.origin !== signInOrigin || url.pathname !== '/authorize' || url.searchParams.get('response_type') !== 'code' || !state) {
    return null;
  }
  const port = Number(back.port);
  if (back.protocol !== 'http:' || back.hostname !== CALLBACK_HOST || back.pathname !== CALLBACK_PATH || back.search || back.hash) {
    return null;
  }
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return { authorizeUrl: rawUrl, port, state };
}

/** What the window shows while a sign-in goes through the browser. */
export interface SignInView {
  waiting(request: SignInRequest): void;
  /** The browser came back: the window finishes the sign-in at this address of the web app. */
  finish(appUrl: string): void;
  failed(request: SignInRequest, reason: string): void;
}

/** What the return page passes on: the code and state, or Auth0's error. */
export type SignInReturnParams = Record<string, string>;

interface Pending {
  request: SignInRequest;
  server: http.Server;
  timer: NodeJS.Timeout;
  /** The caller waiting for the return itself (collect), instead of the window finishing the sign-in. */
  waiter?: { resolve(params: SignInReturnParams): void; reject(reason: Error): void };
}

/**
 * Signs in through the default browser, where passkeys, Touch ID and saved passwords work. The
 * browser comes back to a one-time page on 127.0.0.1, which takes only the state it was opened
 * with. On the live site the window then finishes the sign-in with the code, holding the PKCE
 * secret; with the bundled page the main process does (collect), holding it itself. Either way the
 * code is useless to anyone else.
 */
export class BrowserSignIn {
  private pending?: Pending;

  constructor(
    private readonly options: { appOrigin: string; opener: ExternalOpener; view: SignInView; timeoutMs?: number },
  ) {}

  /**
   * Opens the sign-in in the browser. A newer sign-in replaces one still waiting. On the same port
   * it keeps the return page already listening there: on macOS a port can stay taken for a moment
   * after its server closes, so listening on it again at once could fail as if another app held it.
   */
  async start(request: SignInRequest): Promise<void> {
    const pending = this.pending;
    if (pending?.request.port === request.port) {
      clearTimeout(pending.timer);
      pending.waiter?.reject(new Error('A newer sign-in replaced this one.'));
      this.pending = { request, server: pending.server, timer: this.timeLimit() };
    } else {
      await this.cancel();
      const server = http.createServer((req, res) => this.answer(server, req, res));
      try {
        await listen(server, request.port);
      } catch (error) {
        const busy = (error as NodeJS.ErrnoException).code === 'EADDRINUSE';
        this.options.view.failed(
          request,
          busy ? `Another app on this Mac is using port ${request.port}. Quit it, then try again.` : String(error),
        );
        return;
      }
      this.pending = { request, server, timer: this.timeLimit() };
    }
    this.options.view.waiting(request);
    openOutside(request.authorizeUrl, this.options.opener);
  }

  /**
   * Opens the sign-in and waits for the browser to come back with the code and state (UA-446): the
   * Mac app owns the exchange. The window still shows the waiting page meanwhile and comes back to
   * the app after. Rejects when the return page couldn't start, the sign-in timed out, or was cancelled.
   */
  async collect(request: SignInRequest): Promise<SignInReturnParams> {
    await this.start(request);
    const pending = this.pending;
    if (!pending || pending.request !== request) throw new Error("The sign-in couldn't start.");
    return new Promise<SignInReturnParams>((resolve, reject) => {
      pending.waiter = { resolve, reject };
    });
  }

  isWaiting(): boolean {
    return this.pending !== undefined;
  }

  async cancel(): Promise<void> {
    const pending = this.pending;
    this.pending = undefined;
    if (!pending) return;
    clearTimeout(pending.timer);
    pending.waiter?.reject(new Error('The sign-in was cancelled.'));
    pending.server.closeAllConnections();
    await new Promise<void>((resolve) => pending.server.close(() => resolve()));
  }

  private timeLimit(): NodeJS.Timeout {
    const timer = setTimeout(() => void this.cancel(), this.options.timeoutMs ?? SIGN_IN_TIMEOUT_MS);
    timer.unref();
    return timer;
  }

  private answer(server: http.Server, req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? '/', `http://${CALLBACK_HOST}`);
    if (req.method !== 'GET' || url.pathname !== CALLBACK_PATH) {
      send(res, 404, simplePage('Not found', `This page only finishes a sign-in to ${APP_NAME}.`));
      return;
    }
    const answered = url.searchParams.has('code') || url.searchParams.has('error');
    const request = this.pending?.server === server ? this.pending.request : undefined;
    if (!request || url.searchParams.get('state') !== request.state || !answered) {
      send(res, 400, simplePage("This sign-in isn't for this app", `Go back to ${APP_NAME} and sign in from there.`));
      return;
    }
    const failed = url.searchParams.has('error');
    send(res, 200, failed
      ? simplePage("Sign-in didn't finish", `Go back to ${APP_NAME} to try again. You can close this tab.`)
      : simplePage("You're signed in", `Go back to ${APP_NAME}. You can close this tab.`));
    const forwarded = new URLSearchParams();
    for (const key of RETURN_PARAMS) {
      const value = url.searchParams.get(key);
      if (value !== null) forwarded.set(key, value);
    }
    const waiter = this.pending?.waiter;
    if (this.pending) this.pending.waiter = undefined;
    void this.cancel();
    if (waiter) {
      waiter.resolve(Object.fromEntries(forwarded));
      this.options.view.finish(`${this.options.appOrigin}/`);
    } else {
      this.options.view.finish(`${this.options.appOrigin}/?${forwarded}`);
    }
  }
}

/** The window's page while the person signs in in the browser. */
export function signInWaitingPage(request: SignInRequest, appOrigin: string): string {
  return dataPage(simplePage(
    'Finish signing in in your browser',
    'We opened the sign-in page in your browser, where you can use a passkey or Touch ID. Sign in there, then come back here.',
    [{ href: request.authorizeUrl, label: 'Open the sign-in page again' }, { href: appOrigin, label: 'Cancel' }],
  ));
}

/** The window's page when the return page couldn't start. */
export function signInFailedPage(request: SignInRequest, reason: string, appOrigin: string): string {
  return dataPage(simplePage("Couldn't start signing in", reason, [
    { href: request.authorizeUrl, label: 'Try again' },
    { href: appOrigin, label: 'Back' },
  ]));
}

function listen(server: http.Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, CALLBACK_HOST, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

function send(res: http.ServerResponse, status: number, html: string): void {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' });
  res.end(html);
}
