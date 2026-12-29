import fs from 'fs';
import path from 'path';
import { APP_SCHEME, APP_SCHEME_HOST } from './config';

/** The parts of Electron's protocol module the scheme uses, so tests can pass a fake. */
export interface ProtocolLike {
  registerSchemesAsPrivileged(schemes: { scheme: string; privileges: Record<string, boolean> }[]): void;
  handle(scheme: string, handler: (request: Request) => Response | Promise<Response>): void;
}

/**
 * Registers the app's scheme before app.ready: standard, so the page has an origin and relative
 * URLs resolve; secure, so it counts as HTTPS does; fetch and CORS, so the page's own fetch calls
 * work; streaming, so a generation streams through protocol.handle.
 */
export function registerAppScheme(protocol: Pick<ProtocolLike, 'registerSchemesAsPrivileged'>): void {
  protocol.registerSchemesAsPrivileged([{
    scheme: APP_SCHEME,
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
  }]);
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.wasm': 'application/wasm',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
};

/** The content type for a file's extension; anything unknown is served as bytes. */
export function contentTypeFor(file: string): string {
  return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * Where the page may send an attachment's bytes besides the scheme: the attachments bucket's S3
 * host, which a presign from the cloud points at when no engine sidecar answers the upload (the
 * sidecar answers with a same-origin URL). A deployment names its own bucket's host
 * (readAttachmentOrigins in buildTarget.ts); this is the default.
 */
export const DEFAULT_ATTACHMENT_ORIGINS: readonly string[] = ['https://*.s3.amazonaws.com'];

/** A connect-src source the page may get: https and a host, or `*.` and one; no path, port or bare wildcard. */
const HTTPS_SOURCE = /^https:\/\/(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/**
 * A deployment's attachment origins, a list or a comma-separated string: null when there is none
 * or any entry isn't an https host source (so the default stays), an empty list when it names none.
 */
export function parseAttachmentOrigins(value: unknown): string[] | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'string' && !value.trim()) return [];
  const entries = typeof value === 'string' ? value.split(',') : Array.isArray(value) ? value : null;
  if (!entries || entries.some((entry) => typeof entry !== 'string')) return null;
  const origins = (entries as string[]).map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  return origins.every((origin) => HTTPS_SOURCE.test(origin)) ? [...new Set(origins)] : null;
}

/** Whether the url is on one of those origins, as the page's connect-src matches them: https on its usual port, `*.` for any name below. */
export function onAttachmentOrigin(url: URL, origins: readonly string[]): boolean {
  if (url.protocol !== 'https:' || url.port || url.username || url.password) return false;
  return origins.some((origin) => {
    const host = origin.slice('https://'.length);
    return host.startsWith('*.') ? url.hostname.endsWith(host.slice(1)) : url.hostname === host;
  });
}

/**
 * The page's Content-Security-Policy: scripts only from the scheme; styles from the scheme and
 * inline, which the composer's editor (CodeMirror) needs for the style elements it makes; API calls
 * only same-origin, so the facade sees every one, and an attachment's bytes also to the attachments
 * bucket (`attachmentOrigins`); images from the scheme, data URLs and, for account pictures and
 * attachments, https; fonts from the scheme and data URLs. No frames, no other base, no plugins.
 */
export function contentSecurityPolicy(attachmentOrigins: readonly string[] = DEFAULT_ATTACHMENT_ORIGINS): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    ["connect-src 'self'", ...attachmentOrigins].join(' '),
    "img-src 'self' data: blob: https:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "worker-src 'self' blob:",
    "manifest-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

/** The policy with the default attachment origins. */
export const CONTENT_SECURITY_POLICY = contentSecurityPolicy();

/** A hashed asset of the build, under /static/ or named with a content hash: safe to cache for good. */
const HASHED_ASSET = /^\/static\/|\.[0-9a-f]{8,}\.[a-z0-9]+$/i;

export interface AppSchemeOptions {
  /** The web build's folder: index.html and its assets. Null when the app has none. */
  webBuildDir: string | null;
  /** Answers every request under /api/. */
  api: (request: Request) => Promise<Response>;
  /** Where the page may send an attachment's bytes besides the scheme; DEFAULT_ATTACHMENT_ORIGINS when absent. */
  attachmentOrigins?: readonly string[];
  readFile?: (file: string) => Promise<Buffer>;
}

/**
 * The file a path maps to inside the build, or null when it would leave the folder. A path with no
 * extension is one of the router's pages, so it gets index.html.
 */
export function resolveWebFile(webBuildDir: string, pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const wanted = path.extname(decoded) ? decoded : '/index.html';
  const root = path.resolve(webBuildDir);
  const file = path.resolve(root, `.${path.posix.normalize(`/${wanted}`)}`);
  if (file !== root && !file.startsWith(`${root}${path.sep}`)) return null;
  return file;
}

function notFound(): Response {
  return new Response('Not found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } });
}

/**
 * Whether the file, links followed, is still inside the build folder (UA-465): a link planted in
 * the build that points outside it serves nothing. A file that isn't there is a 404 either way.
 */
async function staysInside(root: string, file: string): Promise<boolean> {
  try {
    const [realRoot, realFile] = await Promise.all([fs.promises.realpath(root), fs.promises.realpath(file)]);
    return realFile === realRoot || realFile.startsWith(`${realRoot}${path.sep}`);
  } catch {
    return false;
  }
}

/**
 * The scheme's handler: `unbiase-app://app/api/*` is the facade; every other path is a file of the
 * web build, index.html for the router's pages. HTML carries the policy and is never cached; the
 * build's hashed assets are cached for good; the rest is checked each time.
 */
export function createAppSchemeHandler(options: AppSchemeOptions): (request: Request) => Promise<Response> {
  const readFile = options.readFile ?? ((file: string) => fs.promises.readFile(file));
  const policy = contentSecurityPolicy(options.attachmentOrigins ?? DEFAULT_ATTACHMENT_ORIGINS);
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.host !== APP_SCHEME_HOST) return notFound();
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return options.api(request);
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response('Method not allowed', { status: 405 });
    if (!options.webBuildDir) {
      return new Response('This build of the app carries no web build.', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    }
    const file = resolveWebFile(options.webBuildDir, url.pathname);
    if (!file || !(await staysInside(options.webBuildDir, file))) return notFound();
    let bytes: Buffer;
    try {
      bytes = await readFile(file);
    } catch {
      return notFound();
    }
    const html = path.extname(file).toLowerCase() === '.html';
    const headers: Record<string, string> = {
      'content-type': contentTypeFor(file),
      'content-length': String(bytes.byteLength),
      'cache-control': html ? 'no-store' : HASHED_ASSET.test(url.pathname) ? 'public, max-age=31536000, immutable' : 'no-cache',
      'x-content-type-options': 'nosniff',
    };
    if (html) headers['content-security-policy'] = policy;
    return new Response(request.method === 'HEAD' ? null : new Uint8Array(bytes), { status: 200, headers });
  };
}
