import fs from 'fs';
import path from 'path';

/** An attachment's bytes on the app scheme, as the engine's view route names them (UA-622). */
const CONTENT_PATH = /^\/api\/v1\/attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/content$/;

/** File name extensions for what the engine serves an attachment as. */
const EXTENSIONS: Record<string, string> = {
  'application/pdf': 'pdf',
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/heic': 'heic',
};

/** The attachment a URL opens, when it is one of ours: our origin, the content route, a well-formed id. */
export function attachmentContentId(rawUrl: string, appOrigin: string): string | null {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return null;
  }
  // A custom scheme has no origin of its own in Node (`null`), so it is put together from its parts.
  if (`${url.protocol}//${url.host}` !== appOrigin || url.search || url.hash) return null;
  return CONTENT_PATH.exec(url.pathname)?.[1] ?? null;
}

export interface AttachmentOpener {
  /** The facade, which relays the read to the engine as the page's own calls are. */
  api(request: Request): Promise<Response>;
  /** Where opened attachments are written: a folder of the app's own. */
  dir: string;
  /** Hands the file to the Mac's default app (shell.openPath); its error text, empty when it opened. */
  open(file: string): Promise<string>;
  /** Hidden runs open nothing on the screen. */
  hidden: boolean;
  log(event: string, fields?: Record<string, string | number | boolean | null>): void;
}

/**
 * An attachment the page asked to open in a new window (a reply's PDF card, an image's thumbnail):
 * the page has no other window, so its bytes are read through the facade, written to the app's
 * own folder (0700, the file 0600) and handed to the Mac's default app, as a browser hands a
 * download to Preview. Answers the file, or null when it couldn't be read.
 */
export async function openAttachment(url: string, attachmentId: string, opener: AttachmentOpener): Promise<string | null> {
  const response = await opener.api(new Request(url, { method: 'GET' }));
  if (!response.ok) {
    opener.log('attachment not opened', { status: response.status });
    return null;
  }
  const type = (response.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  const bytes = Buffer.from(await response.arrayBuffer());
  fs.mkdirSync(opener.dir, { recursive: true, mode: 0o700 });
  const file = path.join(opener.dir, `${attachmentId}.${EXTENSIONS[type] ?? 'bin'}`);
  fs.writeFileSync(file, bytes, { mode: 0o600 });
  if (!opener.hidden) {
    const failed = await opener.open(file);
    if (failed) opener.log('attachment not opened', { reason: 'open' });
  }
  opener.log('attachment opened', { bytes: bytes.length, type: EXTENSIONS[type] ?? 'bin' });
  return file;
}
