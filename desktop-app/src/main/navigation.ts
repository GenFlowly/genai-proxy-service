import type { AppConfig } from './config';
import { isAllowedUrl } from './security';

/** The parts of WebContents opening a page uses, so tests can pass a fake. */
export interface PageContents {
  getURL(): string;
  executeJavaScript(code: string): Promise<unknown>;
  loadURL(url: string): Promise<void>;
}

/** The address of one of the web app's pages. A path that would leave the web app's origin is refused. */
export function pageUrl(path: string, startUrl: string): string {
  const url = new URL(path, startUrl);
  if (!path.startsWith('/') || url.origin !== new URL(startUrl).origin) throw new Error(`Not a page of the web app: ${path}`);
  return url.href;
}

/**
 * Changes the web app's page without a reload: its router follows popstate. The path goes in as a
 * JSON string literal, and the script's value is undefined, so nothing of the page comes back.
 */
export function inPlaceScript(path: string): string {
  return `history.pushState({}, '', ${JSON.stringify(path)}); dispatchEvent(new PopStateEvent('popstate')); void 0;`;
}

/**
 * Opens one of the web app's pages in the window. When the window shows the web app, its router
 * changes page in place, so what's open there stays open; any other page (sign-in, the error page)
 * is replaced by the web app's page.
 */
export async function navigateTo(contents: PageContents, path: string, config: Pick<AppConfig, 'startUrl' | 'appOrigins'>): Promise<void> {
  const url = pageUrl(path, config.startUrl);
  if (isAllowedUrl(contents.getURL(), config.appOrigins)) {
    try {
      await contents.executeJavaScript(inPlaceScript(path));
      return;
    } catch {
      // The page went away while the script ran, or wouldn't take it: loading the page still gets there.
    }
  }
  await contents.loadURL(url);
}
