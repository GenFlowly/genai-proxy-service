export const MARKER_PRODUCT = 'GenflowlyDesktop';

const MARKER_PATTERN = new RegExp(`${MARKER_PRODUCT}/(\\S+) runner/([0-9a-f-]{36})`, 'i');

/** What the server reads to know a call came from this Mac app: its version and its runner. */
export function desktopMarker(version: string, runnerId: string): string {
  return `${MARKER_PRODUCT}/${version} runner/${runnerId}`;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * The window's user agent: Chrome's, without the Electron and app tokens Google sign-in refuses,
 * plus our marker. The server reads the marker to know a run was started from this Mac app.
 */
export function buildUserAgent(
  defaultUserAgent: string,
  app: { name: string; version: string; runnerId: string },
): string {
  // Electron writes the app token with the name's spaces removed ("UnbiaseCode/0.1.0").
  const names = [app.name, app.name.replace(/\s+/g, '')].map(escapeRegExp).join('|');
  const appToken = new RegExp(`\\s*(?:${names})/${escapeRegExp(app.version)}`, 'g');
  const base = defaultUserAgent
    .replace(/\s*Electron\/\S+/, '')
    .replace(appToken, '')
    .replace(/\s+/g, ' ')
    .trim();
  return `${base} ${desktopMarker(app.version, app.runnerId)}`;
}

export function parseMarker(userAgent: string | undefined): { version: string; runnerId: string } | null {
  const match = userAgent?.match(MARKER_PATTERN);
  return match ? { version: match[1], runnerId: match[2].toLowerCase() } : null;
}
