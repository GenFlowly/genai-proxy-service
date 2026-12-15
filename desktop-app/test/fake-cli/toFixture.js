#!/usr/bin/env node
/*
 * Turns a recording (record.js) into a fake CLI fixture: each line with the wait before it, how
 * the run ended, and what the CLI prints if it's stopped partway. It also takes out what must not
 * be committed: this Mac's paths, the account's rate-limit usage, and the person's own skills and
 * plugins in the start event. The events keep their shape.
 *
 *   node test/fake-cli/toFixture.js <recording.json> <fixture.jsonl> <options.json>
 *
 * options: {
 *   "note": "where the recording came from",
 *   "replace": [["/real/path", "/Users/dev/demo"]],   strings replaced everywhere, in order
 *   "writes": [{"afterLine": 4, "path": "README.md", "append": "text"}],   file edits to replay
 *   "insert": [{"afterLine": 9, "stdout": "<line>"}],   extra lines, for the unknown-output case
 *   "stopAfterMs": 60000   for a stopped run: wait this long, then only SIGTERM ends it
 * }
 */
const fs = require('fs');

const NEUTRAL_RATE_LIMIT = { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.1, isUsingOverage: false };
const PERSONAL_INIT_LISTS = ['slash_commands', 'terminal_slash_commands', 'agents', 'skills', 'plugins'];

function scrub(value, replace) {
  if (typeof value === 'string') return replace.reduce((text, [from, to]) => text.split(from).join(to), value);
  if (Array.isArray(value)) return value.map((item) => scrub(item, replace));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [scrub(key, replace), scrub(item, replace)]));
  }
  return value;
}

function scrubLine(line, replace) {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return scrub(line, replace);
  }
  if (event.type === 'rate_limit_event') event.rate_limit_info = NEUTRAL_RATE_LIMIT;
  if (event.type === 'system' && event.subtype === 'init') {
    for (const key of PERSONAL_INIT_LISTS) if (Array.isArray(event[key])) event[key] = [];
  }
  return JSON.stringify(scrub(event, replace));
}

function toFixture(recording, options = {}) {
  const replace = options.replace ?? [];
  const steps = [];
  const stopAt = recording.lines.findIndex((l) => l.stream === 'note' && l.line === 'SIGTERM sent');
  const before = stopAt >= 0 ? recording.lines.slice(0, stopAt) : recording.lines;
  let previous = 0;
  before.forEach((l, index) => {
    if (l.stream === 'note') return;
    steps.push({ [l.stream]: scrubLine(l.line, replace), delayMs: Math.max(0, l.t - previous) });
    previous = l.t;
    for (const w of (options.writes ?? []).filter((w) => w.afterLine === index)) {
      steps.push({ write: { path: w.path, append: w.append } });
    }
    for (const extra of (options.insert ?? []).filter((x) => x.afterLine === index)) steps.push({ stdout: extra.stdout });
  });
  if (stopAt >= 0) {
    const after = recording.lines.slice(stopAt + 1).filter((l) => l.stream === 'stdout');
    steps.push({ onStop: { stdout: after.map((l) => scrubLine(l.line, replace)), exit: recording.code } });
    steps.push({ sleepMs: options.stopAfterMs ?? 60000 });
  }
  steps.push({ exit: stopAt >= 0 ? 0 : recording.code });
  const header = [
    `// ${options.note ?? 'Recorded from a real run.'}`,
    `// Command: ${scrub(recording.command.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' '), replace)}`,
  ];
  return [...header, ...steps.map((step) => JSON.stringify(step))].join('\n') + '\n';
}

module.exports = { toFixture, scrubLine };

if (require.main === module) {
  const [recordingPath, fixturePath, optionsPath] = process.argv.slice(2);
  const recording = JSON.parse(fs.readFileSync(recordingPath, 'utf8'));
  const options = optionsPath ? JSON.parse(fs.readFileSync(optionsPath, 'utf8')) : {};
  fs.writeFileSync(fixturePath, toFixture(recording, options));
  console.log(`Wrote ${fixturePath}`);
}
