import type { AppConfig } from './config';
import { isAllowedUrl, originOf } from './security';

/** The parts of WebContents opening a page uses, so tests can pass a fake. */
export interface PageContents {
  getURL(): string;
  executeJavaScript(code: string): Promise<unknown>;
  loadURL(url: string): Promise<void>;
}

/** The address of one of the web app's pages. A path that would leave the web app's origin is refused. */
export function pageUrl(path: string, startUrl: string): string {
  const url = new URL(path, startUrl);
  if (!path.startsWith('/') || originOf(url) !== originOf(new URL(startUrl))) throw new Error(`Not a page of the web app: ${path}`);
  return url.href;
}

/**
 * Chat and Build go back to the conversation last open there: the web app keeps it per tab in
 * sessionStorage, as /chat/<id> or /build/<id> (UA-341). A bare /chat or /build starts a new chat.
 */
const REMEMBERED_CONVERSATION: Readonly<Record<string, { key: string; pattern: string }>> = {
  '/chat': { key: 'unbiase:lastConversationPath:chat', pattern: '^/chat/[^/?#]+$' },
  '/build': { key: 'unbiase:lastConversationPath:build', pattern: '^/build/[^/?#]+$' },
};

/** How a page is opened: `fresh` starts a new chat on Chat or Build rather than going back to the one they remember. */
export interface OpenOptions {
  fresh?: boolean;
}

/**
 * Changes the web app's page without a reload: its router follows popstate. For Chat and Build the
 * page's remembered conversation is read and checked inside the page, unless the open is fresh. Every
 * literal goes in as a JSON string, and the script's value is undefined, so nothing of the page comes back.
 */
export function inPlaceScript(path: string, options: OpenOptions = {}): string {
  const remembered = !options.fresh && Object.hasOwn(REMEMBERED_CONVERSATION, path) ? REMEMBERED_CONVERSATION[path] : undefined;
  const target = remembered
    ? `(function () { try { var p = sessionStorage.getItem(${JSON.stringify(remembered.key)}); if (typeof p === 'string' && new RegExp(${JSON.stringify(remembered.pattern)}).test(p)) return p; } catch (e) {} return ${JSON.stringify(path)}; })()`
    : JSON.stringify(path);
  return `history.pushState({}, '', ${target}); dispatchEvent(new PopStateEvent('popstate')); void 0;`;
}

/**
 * Opens one of the web app's pages in the window. When the window shows the web app, its router
 * changes page in place, so what's open there stays open; any other page (sign-in, the error page)
 * is replaced by the web app's page.
 */
export async function navigateTo(contents: PageContents, path: string, config: Pick<AppConfig, 'startUrl' | 'appOrigins'>, options: OpenOptions = {}): Promise<void> {
  const url = pageUrl(path, config.startUrl);
  if (isAllowedUrl(contents.getURL(), config.appOrigins)) {
    try {
      await contents.executeJavaScript(inPlaceScript(path, options));
      return;
    } catch {
      // The page went away while the script ran, or wouldn't take it: loading the page still gets there.
    }
  }
  await contents.loadURL(url);
}
