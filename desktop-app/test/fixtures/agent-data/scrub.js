/*
 * Takes out of a vendor's files what must not be committed: this Mac's home path (in text, in
 * JSON keys and values, and in Claude Code's slug form), e-mail addresses, anything that looks like
 * a sign-in or a key, and the account ids Claude Code writes into its records. Transcript records
 * keep their shape; only the api-request family is dropped, because those records carry whole
 * request bodies and are not part of the conversation.
 */
const os = require('os');

const FIXTURE_HOME = '/Users/fixture';
const REDACTED = '[redacted]';
const EMAIL = 'person@example.com';

const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

/**
 * What a sign-in or a key looks like wherever it sits in the text. The vendor prefixes go first;
 * the two generic runs at the end catch hex keys and session ids, and mixed-case base64-like keys
 * with no separators. Not touched: hyphenated ids (uuids), a run with a vendor's `msg_`-style
 * prefix, and exactly 40 hex characters, which is a git commit and coding tools write those everywhere.
 */
const TOKEN_PATTERNS = [
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\beyJ[A-Za-z0-9_-]{30,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bgl(?:sa_|c_|pat-)[A-Za-z0-9_=-]{16,}/g,
  /\bxox[abeprs]-[A-Za-z0-9-]{10,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /(?<=\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/g,
  /(?<![0-9A-Za-z_])(?:[0-9a-fA-F]{32,39}|[0-9a-fA-F]{41,})(?![0-9A-Za-z_])/g,
  /(?<![A-Za-z0-9+_])(?=[A-Za-z0-9+]*\d)(?=[A-Za-z0-9+]*[a-z])(?=[A-Za-z0-9+]*[A-Z])[A-Za-z0-9+]{40,}={0,2}(?![A-Za-z0-9+=])/g,
];

/** Record types dropped from a transcript: they hold request bodies, not the conversation. */
const DROPPED_RECORD_TYPES = ['api-request', 'api-request-blob', 'api-request-shape'];

/** Fields whose string value is an account or machine id, replaced at any depth. */
const REDACTED_FIELDS = ['userID', 'userId', 'organizationUuid', 'machineID', 'accountUuid'];

/** Claude Code's folder slug: `/` and `.` become `-`. */
function slugOf(folder) {
  return folder.replace(/[/.]/g, '-');
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The home path and its slug, each followed by a boundary, so the home of a user `al` leaves `/Users/alice` alone. */
function homePatterns(home = os.homedir()) {
  return [
    [new RegExp(`${escapeRegExp(home)}(?![A-Za-z0-9_])`, 'g'), FIXTURE_HOME],
    [new RegExp(`${escapeRegExp(slugOf(home))}(?![A-Za-z0-9_])`, 'g'), slugOf(FIXTURE_HOME)],
  ];
}

function scrubText(text, home = os.homedir()) {
  let out = text;
  for (const [pattern, replacement] of homePatterns(home)) out = out.replace(pattern, replacement);
  out = out.replace(EMAIL_PATTERN, EMAIL);
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, REDACTED);
  return out;
}

/** Scrubs every string in a JSON value, keys included, and blanks the account id fields. */
function scrubValue(value, home = os.homedir()) {
  if (typeof value === 'string') return scrubText(value, home);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, home));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [
      scrubText(key, home),
      REDACTED_FIELDS.includes(key) && typeof item === 'string' ? REDACTED : scrubValue(item, home),
    ]));
  }
  return value;
}

function isDroppedRecord(value) {
  return !!value && typeof value === 'object' && DROPPED_RECORD_TYPES.includes(value.type);
}

/**
 * Scrubs a JSON Lines file. A line that is not JSON is scrubbed as text and kept, so a transcript
 * cut mid-line stays cut. Gives the text and how many records of each dropped type went.
 */
function scrubJsonl(text, home = os.homedir()) {
  const dropped = {};
  const lines = [];
  const endsWithNewline = text.endsWith('\n');
  for (const line of (endsWithNewline ? text.slice(0, -1) : text).split('\n')) {
    let record;
    try {
      record = JSON.parse(line);
    } catch {
      lines.push(scrubText(line, home));
      continue;
    }
    if (isDroppedRecord(record)) {
      dropped[record.type] = (dropped[record.type] ?? 0) + 1;
      continue;
    }
    lines.push(JSON.stringify(scrubValue(record, home)));
  }
  return { text: lines.join('\n') + (endsWithNewline ? '\n' : ''), dropped, kept: lines.length };
}

/** Rebuilds ~/.claude.json from the two keys the importer reads: the MCP servers, global and per project. */
function scrubClaudeJson(text, home = os.homedir()) {
  const parsed = JSON.parse(text);
  const out = {};
  if (parsed.mcpServers && typeof parsed.mcpServers === 'object') out.mcpServers = parsed.mcpServers;
  const projects = {};
  for (const [folder, project] of Object.entries(parsed.projects ?? {})) {
    if (project && typeof project === 'object' && project.mcpServers && Object.keys(project.mcpServers).length) projects[folder] = { mcpServers: project.mcpServers };
  }
  if (Object.keys(projects).length) out.projects = projects;
  return JSON.stringify(scrubValue(out, home), null, 2) + '\n';
}

module.exports = { FIXTURE_HOME, REDACTED, EMAIL, EMAIL_PATTERN, TOKEN_PATTERNS, DROPPED_RECORD_TYPES, REDACTED_FIELDS, slugOf, homePatterns, scrubText, scrubValue, scrubJsonl, scrubClaudeJson, isDroppedRecord };
