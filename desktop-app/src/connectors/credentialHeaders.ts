/**
 * Text that spells a key out, by the proxy's rules (utils/CredentialHeaders.kt and the log half of
 * utils/SecretRedaction.kt), so the Mac refuses what the cloud refuses: a connector header, or a local
 * MCP server's argument. A key is kept once under a name and named as `{{credential.<name>}}` (a
 * header) or a secret name (an argument); the value is filled in only when the call is made.
 */

/** Headers whose value is a credential often enough to insist on a placeholder. */
export const CREDENTIAL_HEADER_NAMES: readonly string[] = ['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'api-key', 'apikey', 'x-auth-token', 'x-access-token'];
export const PLACEHOLDER_PREFIX = '{{credential.';

const MARKER = '[redacted]';
const KEY = 'A-Za-z0-9_\\-';
const PLACEHOLDER = /\{\{[^}]*}}/g;
const LABELLED = /\b(authorization|x-api-key|api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|token|secret|password)(["']?\s*[:=]\s*["']?)(?:bearer\s+)?[^\s"',;&}\]]+/gi;
const QUERY_PARAM = /([?&][a-z_-]*(?:key|token|secret|signature|sig)=)[^&\s"'#]+/gi;
const BEARER = /\bbearer\s+[A-Za-z0-9._~+/=-]+/gi;
const JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g;
const VENDOR_PREFIXED = new RegExp(`(?<![A-Za-z0-9])(?:sk-|sk_|xai-|gsk_|pa-|AIza|hf_|tvly-|ek_|gfy_|fm2_|ghp_|github_pat_|xoxb-|xoxp-)(?:[${KEY}*\\u2026]|\\.{2,})+`, 'g');
// A log line carries markdown, whose bold is two asterisks, so a masked key needs three or more, or an ellipsis.
const MASKED_WITH_TAIL = new RegExp(`(?<![${KEY}])[${KEY}]*(?:\\*{3,}|\\u2026|\\.{3,})[${KEY}]+`, 'g');
const MASKED_WITH_HEAD = new RegExp(`(?<![${KEY}])[${KEY}]{2,}\\*{3,}`, 'g');
const SECRET_RUN = new RegExp(`(?<![${KEY}+/])[${KEY}+/]{32,}=*`, 'g');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX = /^[0-9a-f_-]+$/i;

/** A run of 32 or more key characters that mixes cases and digits and isn't a uuid or a hash. */
function looksLikeSecret(run: string): boolean {
  if (UUID.test(run) || HEX.test(run)) return false;
  return /[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run);
}

/** SecretRedaction.redactLog: the text with every key-shaped token masked, or null when nothing was. */
export function redactForLog(text: string): string | null {
  if (!text) return null;
  let out = text.replace(LABELLED, (_match, label: string, separator: string) => `${label}${separator}${MARKER}`);
  out = out.replace(QUERY_PARAM, (_match, prefix: string) => `${prefix}${MARKER}`);
  out = out.replace(BEARER, `Bearer ${MARKER}`);
  out = out.replace(JWT, MARKER);
  out = out.replace(VENDOR_PREFIXED, MARKER);
  out = out.replace(MASKED_WITH_TAIL, MARKER);
  out = out.replace(MASKED_WITH_HEAD, MARKER);
  out = out.replace(SECRET_RUN, (run) => (looksLikeSecret(run) ? MARKER : run));
  return out !== text ? out : null;
}

/**
 * CredentialHeaders.holdsPlainSecret: whether `value` spells a key out. A credential header that
 * names no `{{credential.…}}` does; so does any text that, placeholders aside, holds a key-shaped
 * token. An argument is checked with no header name.
 */
export function holdsPlainSecret(name: string, value: string): boolean {
  if (CREDENTIAL_HEADER_NAMES.includes(name.trim().toLowerCase()) && !value.includes(PLACEHOLDER_PREFIX)) return true;
  return pieces(value).some((piece) => redactForLog(piece.replace(PLACEHOLDER, '')) !== null);
}

const FILE_PATH = /^(?:~|\.{1,2})?\/[^\s]*$/;

/**
 * A file path is judged one segment at a time: the whole of `/Users/john2/mcp/server.js` is one
 * 32-character run of mixed letters and digits, but no segment of it is, while a key kept in a
 * path still fills a segment of its own (UA-649).
 */
function pieces(value: string): string[] {
  return FILE_PATH.test(value) ? value.split('/') : [value];
}
