import fs from 'fs';
import path from 'path';
import { createClaudeCodeImporter } from '../../src/agent-data/importers/claudeCode';
import { importerFor } from '../../src/agent-data/importers/registry';
import { isVendor } from '../../src/agent-data/model';
import type { Counts } from '../../src/agent-data/model';
import { folderId, OTHER_FOLDER_ID } from '../../src/agent-data/paths';
import { withSqliteCopy } from '../../src/agent-data/sqliteCopy';
import { FakeHome } from './fakeHomes';
import { fakeContext } from './fakeStore';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const scrub = require('../fixtures/agent-data/scrub.js') as {
  FIXTURE_HOME: string;
  REDACTED: string;
  EMAIL: string;
  EMAIL_PATTERN: RegExp;
  TOKEN_PATTERNS: RegExp[];
  DROPPED_RECORD_TYPES: string[];
  homePatterns(home?: string): [RegExp, string][];
  scrubText(text: string, home?: string): string;
  scrubValue(value: unknown, home?: string): unknown;
  scrubJsonl(text: string, home?: string): { text: string; dropped: Record<string, number>; kept: number };
  scrubClaudeJson(text: string, home?: string): string;
};

interface Transcript {
  dir: string;
  file: string;
  cwd: string;
  uuid: string;
}
interface Quirks {
  home: string;
  cut: Transcript;
  link: Transcript & { linkedProject: string; linkCwd: string };
  gone: Transcript;
  big: { file: string; cwd: string; uuid: string; bytes: number };
  sqlite: { file: string; rows: number };
}
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { makeQuirks } = require('../fixtures/agent-data/quirks.js') as { makeQuirks(dir: string, options?: { bigBytes?: number }): Quirks };

const FIXTURES = path.resolve(__dirname, '..', 'fixtures', 'agent-data');
const HOME = '/home/someone';
const BINARY = /\.(png|jpe?g|gif|pdf)$/i;
const MB = 1024 * 1024;

interface Manifest {
  vendor: string;
  version: string;
  recordedAt: string;
  expected?: Counts;
}

const dirs = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name !== 'generated').map((e) => e.name) : []);

/** Every fixture folder: `<vendor>/<version>` with its manifest. */
function fixtureFolders(): { vendor: string; version: string; dir: string; manifest: Manifest }[] {
  return dirs(FIXTURES).flatMap((vendor) => dirs(path.join(FIXTURES, vendor)).map((version) => {
    const dir = path.join(FIXTURES, vendor, version);
    const file = path.join(dir, 'manifest.json');
    const manifest = fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, 'utf8')) as Manifest) : ({} as Manifest);
    return { vendor, version, dir, manifest };
  }));
}

function textFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const item = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (entry.name !== 'generated') out.push(...textFiles(item));
    } else if (!BINARY.test(entry.name)) out.push(item);
  }
  return out;
}

describe('the agent data fixtures', () => {
  it('has recorded fixtures, and every fixture folder says what it is', () => {
    const folders = fixtureFolders();
    expect(folders.length).toBeGreaterThan(0);
    for (const { vendor, version, manifest } of folders) {
      expect(manifest).toMatchObject({ vendor, version });
      expect(new Date(manifest.recordedAt).toString()).not.toBe('Invalid Date');
    }
  });

  it('holds no real home path, e-mail or key anywhere', () => {
    const forbidden: RegExp[] = [/\/Users\/nk(?![A-Za-z0-9_])/, /-Users-nk(?![A-Za-z0-9_])/, ...scrub.homePatterns().map(([pattern]) => new RegExp(pattern.source)), ...scrub.TOKEN_PATTERNS];
    const findings: string[] = [];
    for (const file of textFiles(FIXTURES)) {
      const text = fs.readFileSync(file, 'utf8');
      const relative = path.relative(FIXTURES, file);
      for (const pattern of forbidden) {
        const hit = text.match(pattern);
        if (hit) findings.push(`${relative}: ${hit[0].slice(0, 60)}`);
      }
      for (const email of text.match(scrub.EMAIL_PATTERN) ?? []) if (!email.endsWith('@example.com')) findings.push(`${relative}: ${email}`);
    }
    expect(findings).toEqual([]);
  });
});

describe('scrub.js', () => {
  it('moves the home to /Users/fixture in text, in JSON keys and values, and in slug form', () => {
    expect(scrub.scrubText(`cwd ${HOME}/code and ${HOME}, not ${HOME}2`, HOME)).toBe('cwd /Users/fixture/code and /Users/fixture, not /home/someone2');
    expect(scrub.scrubText('-home-someone-code and -home-someone', HOME)).toBe('-Users-fixture-code and -Users-fixture');
    expect(scrub.scrubValue({ projects: { [`${HOME}/code`]: { cwd: [`${HOME}/code`] } } }, HOME)).toEqual({ projects: { '/Users/fixture/code': { cwd: ['/Users/fixture/code'] } } });
  });

  it('turns every e-mail into person@example.com', () => {
    expect(scrub.scrubText('from first.last+tag@company.co.uk and noreply@anthropic.com', HOME)).toBe('from person@example.com and person@example.com');
  });

  // Each token is put together at run time, so no credential-shaped literal sits in the source.
  const token = (prefix: string, ...parts: string[]) => [prefix, ...parts].join('');
  it.each([
    ['a JWT', token('eyJ', 'hbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJVadQssw5c'), '[redacted]'],
    ['an Anthropic key', token('sk-ant-', 'api03-abcdefghijklmnopqrstuvwxyz0123456789'), '[redacted]'],
    ['a GitHub token', token('ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789'), '[redacted]'],
    ['a Grafana token', token('glsa_', 'abcdefghijklmnopqrstuvwxyz0123456789_12ab34cd'), '[redacted]'],
    ['a Slack token', token('xoxb-', '123456789012', '-abcdefghijklmnop'), '[redacted]'],
    ['an AWS key id', token('AKIA', 'IOSFODNN7EXAMPLE'), '[redacted]'],
    ['a bearer header', token('Bearer ', 'abc.def-ghi_jkl012345678'), 'Bearer [redacted]'],
    ['a hex key', token('a3f9c2e1', 'd4b8a7f6e5d4c3b2a1f0e9d8'), '[redacted]'],
    ['a long hex key', token('a3f9c2e1', 'd4b8a7f6e5d4c3b2a1f0e9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0'), '[redacted]'],
    ['a base64-like key', token('Qm9iYWxp', 'Y2UxMjM0NTY3ODkwQWJjRGVmR2hpSmtsTW5v'), '[redacted]'],
  ])('redacts %s', (_what, token, expected) => {
    expect(scrub.scrubText(`key=${token} end`, HOME)).toBe(`key=${expected} end`);
  });

  it('leaves uuids, git commits, prefixed ids, paths, prose and model names alone', () => {
    const text = 'ddef6c92-5747-44bf-8015-8389fcc05fe9 at 0c5152bdcd71c029452a3219cc07ff6a65b48a5c in /Users/fixture/workplace/genai-proxy-service/desktop-app/src/agent-data/importers/claudeCode.ts with claude-fable-5-1, toolu_01A6noRGBQrVncQpUx5FLbJn and msg_0da7e20409e91818016b29f3db705487d0950eab6841329a9f';
    expect(scrub.scrubText(text, HOME)).toBe(text);
  });

  it('blanks the account ids wherever they sit', () => {
    expect(scrub.scrubValue({ userID: 'abc', nested: { organizationUuid: 'x', userId: 'y', keep: 'z' } }, HOME)).toEqual({ userID: '[redacted]', nested: { organizationUuid: '[redacted]', userId: '[redacted]', keep: 'z' } });
  });

  it('drops the api-request records from a transcript, counting them, and keeps a cut line cut', () => {
    const lines = [
      JSON.stringify({ type: 'user', cwd: `${HOME}/code`, message: { content: 'hi' } }),
      JSON.stringify({ type: 'api-request', body: 'big' }),
      JSON.stringify({ type: 'api-request-blob', body: 'big' }),
      JSON.stringify({ type: 'api-request-shape', body: 'big' }),
      JSON.stringify({ type: 'assistant', gitBranch: 'main', version: '2.1.309', message: { content: [] } }),
      '{"type":"assistant","message":{"content":[{"type":"text","text":"half',
    ];
    const out = scrub.scrubJsonl(lines.join('\n'), HOME);
    expect(out.dropped).toEqual({ 'api-request': 1, 'api-request-blob': 1, 'api-request-shape': 1 });
    expect(out.kept).toBe(3);
    const kept = out.text.split('\n');
    expect(JSON.parse(kept[0])).toEqual({ type: 'user', cwd: '/Users/fixture/code', message: { content: 'hi' } });
    expect(JSON.parse(kept[1])).toMatchObject({ gitBranch: 'main', version: '2.1.309' });
    expect(kept[2]).toBe('{"type":"assistant","message":{"content":[{"type":"text","text":"half');
    expect(out.text.endsWith('\n')).toBe(false);
    expect(scrub.DROPPED_RECORD_TYPES).toEqual(['api-request', 'api-request-blob', 'api-request-shape']);
  });

  it('keeps only the MCP servers of ~/.claude.json', () => {
    const text = scrub.scrubClaudeJson(JSON.stringify({
      userID: 'u', oauthAccount: { emailAddress: 'me@company.com' }, machineID: 'm',
      mcpServers: { grafana: { command: 'docker', env: { TOKEN: 'glsa_abcdefghijklmnopqrstuvwxyz0123456789' } } },
      projects: { [`${HOME}/code`]: { allowedTools: ['Bash'], mcpServers: { docs: { url: 'https://mcp.example.com' } } }, [`${HOME}/other`]: { allowedTools: [] } },
    }), HOME);
    expect(JSON.parse(text)).toEqual({
      mcpServers: { grafana: { command: 'docker', env: { TOKEN: '[redacted]' } } },
      projects: { '/Users/fixture/code': { mcpServers: { docs: { url: 'https://mcp.example.com' } } } },
    });
  });
});

describe('each importer on its recorded fixture', () => {
  const recorded = fixtureFolders();

  it.each(recorded.map((f) => [`${f.vendor} ${f.version}`, f] as const))('%s imports exactly what its manifest expects', async (_label, fixture) => {
    const home = new FakeHome();
    fs.cpSync(fixture.dir, home.root, { recursive: true });
    const t = fakeContext(home);
    try {
      expect(fixture.manifest.expected).toBeDefined();
      expect(isVendor(fixture.vendor)).toBe(true);
      const importer = importerFor(fixture.vendor as never)!;
      const info = await importer.detect(t.context.homes);
      expect(info.found).toBe(true);
      const summary = await importer.run(t.context);
      expect(summary.errors).toEqual([]);
      expect(summary.counts).toEqual(fixture.manifest.expected);
      expect(t.store.index.listConversations().total).toBe(fixture.manifest.expected!.conversations);
      for (const conversation of t.store.index.listConversations().items) expect(conversation.folderId).not.toBe(OTHER_FOLDER_ID);
    } finally {
      t.cleanup();
      home.remove();
    }
  });
});

describe('the Claude Code importer on the quirks', () => {
  let home: FakeHome;
  let quirks: Quirks;
  let t: ReturnType<typeof fakeContext>;
  beforeAll(async () => {
    home = new FakeHome();
    quirks = makeQuirks(home.root, { bigBytes: 1024 });
    t = fakeContext(home);
    const summary = await createClaudeCodeImporter().run(t.context);
    expect(summary.errors).toEqual([]);
  });
  afterAll(() => {
    t.cleanup();
    home.remove();
  });

  it('drops the line a writer is still on and keeps the rest', () => {
    expect(t.store.index.turns(`claude-code:${quirks.cut.uuid}`).map((turn) => turn.text)).toEqual(['Is the file whole?', 'Not yet.']);
    expect(t.logs.filter((l) => l.event === 'transcript lines skipped')).toEqual([]);
  });

  it('gives a linked project folder and its target one workspace record and one conversation', () => {
    const id = folderId(quirks.link.cwd);
    const page = t.store.index.listConversations({ folderId: id });
    expect(page.items.map((c) => c.vendorId)).toEqual([quirks.link.uuid]);
    expect(t.store.workspaces().filter((w) => w.path === fs.realpathSync(quirks.link.cwd))).toHaveLength(1);
    const name = `${quirks.link.uuid}.jsonl`;
    for (const file of [path.join(quirks.link.dir, name), path.join(quirks.link.linkedProject, name)]) {
      const stat = fs.statSync(file);
      expect(t.store.index.hasFile('claude-code', file, stat.size, stat.mtimeMs)).toBe(true);
    }
  });

  it('keeps a transcript whose folder is gone under that folder, not under "other"', () => {
    // folderId() hashes the path a gone folder had, so its conversations stay together if it comes back.
    const conversation = t.store.index.listConversations().items.find((c) => c.vendorId === quirks.gone.uuid);
    expect(conversation?.folderId).toBe(folderId(quirks.gone.cwd));
    expect(conversation?.folderId).not.toBe(OTHER_FOLDER_ID);
    expect(t.store.workspaces().find((w) => w.id === conversation?.folderId)?.path).toBe(quirks.gone.cwd);
  });

  it('reads the rows of a database whose WAL was never checkpointed', () => {
    expect(fs.statSync(`${quirks.sqlite.file}-wal`).size).toBeGreaterThan(0);
    const count = withSqliteCopy(quirks.sqlite.file, (db) => db.prepare('select count(*) as n from notes').get() as { n: number });
    expect(count.n).toBe(quirks.sqlite.rows);
  });
});

describe('a 50 MB transcript', () => {
  it('imports in under 30 s and under 400 MB of heap', async () => {
    const home = new FakeHome();
    const quirks = makeQuirks(home.root);
    const t = fakeContext(home);
    try {
      expect(quirks.big.bytes).toBeGreaterThanOrEqual(50 * MB);
      const heapBefore = process.memoryUsage().heapUsed;
      const started = Date.now();
      const summary = await createClaudeCodeImporter().run(t.context);
      const elapsed = Date.now() - started;
      const heapDelta = process.memoryUsage().heapUsed - heapBefore;
      expect(summary.errors).toEqual([]);
      expect(summary.counts.conversations).toBe(5);
      expect(elapsed).toBeLessThan(30_000);
      expect(heapDelta).toBeLessThan(400 * MB);
      const big = t.store.index.listConversations().items.find((c) => c.vendorId === quirks.big.uuid);
      expect(big?.turns).toBeGreaterThan(1000);
    } finally {
      t.cleanup();
      home.remove();
    }
  }, 90_000);
});
