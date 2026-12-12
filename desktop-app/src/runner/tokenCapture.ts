/** A request from the page to our API: one of its origins, under /api/. */
export function isApiRequest(rawUrl: string, apiOrigins: readonly string[]): boolean {
  try {
    const url = new URL(rawUrl);
    return apiOrigins.includes(url.origin) && url.pathname.startsWith('/api/');
  } catch {
    return false;
  }
}

function bearer(headers: Record<string, string | string[] | undefined>): string | null {
  const name = Object.keys(headers).find((key) => key.toLowerCase() === 'authorization');
  const value = name ? headers[name] : undefined;
  const match = /^Bearer\s+(\S+)$/.exec(Array.isArray(value) ? value[0] ?? '' : value ?? '');
  return match ? match[1] : null;
}

export interface TokenEvents {
  /** The page sent a token we didn't have: the window is signed in. */
  signedIn(): void;
  signedOut(): void;
}

/**
 * The runner signs in with the window's session (v0): it keeps the latest bearer token the page
 * sends to our API, in memory only, and forgets it when the page's session ends.
 */
export class TokenCapture {
  private token: string | null = null;

  constructor(private readonly apiOrigins: readonly string[], private readonly events: TokenEvents) {}

  current(): string | null {
    return this.token;
  }

  /** Every request the page sends (session.webRequest.onBeforeSendHeaders). */
  observeRequest(url: string, headers: Record<string, string | string[] | undefined>): void {
    if (!isApiRequest(url, this.apiOrigins)) return;
    const token = bearer(headers);
    if (!token || token === this.token) return;
    const wasSignedIn = this.token !== null;
    this.token = token;
    if (!wasSignedIn) this.events.signedIn();
  }

  /** Every answer the page gets (session.webRequest.onCompleted): our API's 401 ends the session. */
  observeResponse(url: string, statusCode: number): void {
    if (statusCode === 401 && isApiRequest(url, this.apiOrigins)) this.signOut();
  }

  /** The page signed out, or the token stopped working. */
  signOut(): void {
    if (this.token === null) return;
    this.token = null;
    this.events.signedOut();
  }
}
