import fs from 'fs';
import path from 'path';
import { DatabaseSync } from 'node:sqlite';
import { configProposals, createOpenCodeImporter, globalInstructionFiles, parseJsonc } from './opencode';
import { convertSession, modelName, OPENCODE_SQL, READ_TABLES, tablesNamed } from './opencodeSessions';
import { FakeHome } from '../../../test/agent-data/fakeHomes';
import { addSession, addTurn, FAKE_SESSIONS, layOpenCodeHome, PLANTED_SECRETS } from '../../../test/agent-data/fakeOpenCodeHome';
import { fakeContext } from '../../../test/agent-data/fakeStore';
import { NEVER_READ } from '../neverRead';
import { folderId } from '../paths';
import { agentHomes } from '../../agentHomes';

const FIXTURE = path.join(__dirname, '..', '..', '..', 'test', 'fixtures', 'agent-data', 'opencode', '2.5.1');

/** Everything the store wrote, as text, the index left out. */
function storeText(root: string): string {
  return fs.readdirSync(root, { recursive: true }).map(String)
    .filter((p) => fs.statSync(path.join(root, p)).isFile() && !p.includes('index.sqlite'))
    .map((p) => fs.readFileSync(path.join(root, p), 'utf8')).join('\n');
}

describe('the OpenCode importer', () => {
  let home: FakeHome;
  let t: ReturnType<typeof fakeContext>;
  beforeEach(() => {
    home = new FakeHome();
    t = fakeContext(home);
  });
  afterEach(() => {
    t.cleanup();
    home.remove();
  });

  it('counts what is there before any import', async () => {
    layOpenCodeHome(home);
    const info = await createOpenCodeImporter().detect(t.context.homes);
    expect(info).toEqual({ vendor: 'opencode', found: true, path: path.join(home.root, '.local', 'share', 'opencode'), counts: { conversations: 3, notes: 0, instructions: 2, skills: 1, mcpServers: 2 } });
    expect((await createOpenCodeImporter().detect({ ...t.context.homes, opencodeData: '/nowhere' })).found).toBe(false);
  });

  it('imports every session into its folder, with the sub-session under its parent, plus the instructions, the skill and the MCP servers', async () => {
    const { folderA, folderB, configPath } = layOpenCodeHome(home);
    const summary = await createOpenCodeImporter().run(t.context);
    expect(summary).toMatchObject({ vendor: 'opencode', counts: { conversations: 3, notes: 0, instructions: 2, skills: 1, mcpServers: 2 }, skipped: 0, errors: [], cancelled: false });

    const a = t.store.index.listConversations({ folderId: folderId(folderA) });
    expect(a.items.map((c) => c.title)).toEqual(['Flaky retrieval test', 'Flaky retrieval test › Find the test']);
    expect(a.items[0]).toMatchObject({ id: `opencode:${FAKE_SESSIONS.a}`, vendor: 'opencode', vendorId: FAKE_SESSIONS.a, model: 'opencode/big-pickle', turns: 4, startedAt: '2026-12-20T10:00:00.000Z', endedAt: '2026-12-20T10:07:00.000Z' });
    expect(t.store.index.turns(a.items[0].id).map((turn) => [turn.role, turn.text])).toEqual([
      ['user', 'Fix the flaky test in retrieval'],
      ['assistant', "I'll look at the test."],
      ['user', 'Now fix it'],
      ['assistant', 'Fixed: the test waited on the wrong port.'],
    ]);
    expect(t.store.index.events(a.items[0].id).map((e) => e.event)).toEqual([
      { type: 'file_read', path: `${folderA}/tests/test_x.py` },
      { type: 'command', status: 'started', id: 'call-2', command: 'pytest tests/test_x.py' },
      { type: 'command', status: 'finished', id: 'call-2', command: 'pytest tests/test_x.py', exitCode: 0, output: '1 passed' },
      { type: 'file_edit', path: `${folderA}/tests/test_x.py` },
      { type: 'mcp_call', status: 'used', server: 'grafana', tool: 'mcp__grafana__query', arguments: '{"q":"up"}', text: '1', durationMs: 500 },
      { type: 'tool', status: 'failed', tool: 'webfetch', text: 'timed out' },
      { type: 'command', status: 'started', id: 'sh-1', command: 'git status' },
      { type: 'command', status: 'finished', id: 'sh-1', command: 'git status', exitCode: 0, output: 'clean' },
    ]);
    expect(a.items[1]).toMatchObject({ vendorId: FAKE_SESSIONS.c, folderId: folderId(folderA), turns: 2 });

    const b = t.store.index.listConversations({ folderId: folderId(folderB) });
    expect(b.items.map((c) => c.title)).toEqual(['Why does the build fail?']);
    expect(t.store.index.events(b.items[0].id).map((e) => e.event)).toEqual([
      { type: 'command', status: 'started', id: 'call-7', command: 'npm run build' },
      { type: 'command', status: 'finished', id: 'call-7', command: 'npm run build', exitCode: 1, output: 'FAILED' },
    ]);

    const raw = a.items[0].rawPath!;
    expect(raw).toBe(path.join(t.store.workspace(folderA).dir, 'history', 'opencode', `${FAKE_SESSIONS.a}.jsonl`));
    const lines = fs.readFileSync(raw, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { type: string; message?: { type: string }; parts?: unknown[] });
    expect(lines[0]).toMatchObject({ type: 'session', id: FAKE_SESSIONS.a, title: 'Flaky retrieval test' });
    expect(lines.slice(1).map((l) => l.message!.type)).toEqual(['user', 'assistant', 'idle', 'user', 'assistant', 'idle', 'shell']);
    expect(lines[2].parts).toHaveLength(4);
    expect(storeText(t.store.paths.root)).toContain('Thinking about it, privately.');

    const instructions = t.store.listNotes(t.store.notesDir(t.store.global, 'instructions'));
    expect(instructions.map((n) => [n.name, n.source]).sort()).toEqual([
      ['AGENTS.md', `opencode ${path.join(home.root, '.config', 'opencode', 'AGENTS.md')}`],
      ['style.md', `opencode ${path.join(home.root, 'notes', 'style.md')}`],
    ]);
    expect(t.logs.filter((l) => l.event === 'instruction entry not copied').map((l) => l.fields?.why)).toEqual(['glob', 'in a project folder', 'url']);
    expect(t.store.listSkills(path.join(t.store.global.dir, 'skills'))).toEqual(['probe']);
    expect(fs.readFileSync(path.join(t.store.global.dir, 'skills', 'probe', '.unbiase-source'), 'utf8')).toBe(`opencode ${path.join(home.root, '.config', 'opencode', 'skills', 'probe')}\n`);
    expect(t.store.proposals('opencode')).toEqual([
      { id: 'opencode:grafana', vendor: 'opencode', name: 'grafana', sourcePath: configPath, command: 'npx', args: ['-y', 'grafana-mcp'], env: { GRAFANA_TOKEN: 'glsa_FAKE_TOKEN' } },
      { id: 'opencode:docs', vendor: 'opencode', name: 'docs', sourcePath: configPath, url: 'https://mcp.example.com/docs', headers: { Authorization: 'Bearer fake' } },
    ]);
    expect(t.progress.at(-1)).toMatchObject({ vendor: 'opencode', phase: 'done', done: 3, total: 3 });
  });

  it('never names a table with sign-ins or secrets, never opens the log, and the store holds none of the planted secrets', async () => {
    layOpenCodeHome(home);
    const sql: string[] = [];
    const opened: string[] = [];
    const realPrepare = DatabaseSync.prototype.prepare;
    const realOpen = fs.openSync;
    const realRead = fs.readFileSync;
    const realCopy = fs.copyFileSync;
    const spyPrepare = jest.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, text: string) { sql.push(text); return realPrepare.call(this, text); });
    const spyOpen = jest.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => { opened.push(String(args[0])); return realOpen(...args); });
    const spyRead = jest.spyOn(fs, 'readFileSync').mockImplementation((...args: Parameters<typeof fs.readFileSync>) => { opened.push(String(args[0])); return realRead(...args); });
    const spyCopy = jest.spyOn(fs, 'copyFileSync').mockImplementation((...args: Parameters<typeof fs.copyFileSync>) => { opened.push(String(args[0])); return realCopy(...args); });
    try {
      const summary = await createOpenCodeImporter().run(t.context);
      expect(summary.errors).toEqual([]);
    } finally {
      spyPrepare.mockRestore();
      spyOpen.mockRestore();
      spyRead.mockRestore();
      spyCopy.mockRestore();
    }
    expect(sql.length).toBeGreaterThan(0);
    for (const table of NEVER_READ.opencode.tables) {
      const pattern = new RegExp(`\\b${table}\\b`, 'i');
      expect(sql.filter((s) => pattern.test(s))).toEqual([]);
    }
    expect(opened.filter((p) => /opencode[/\\](log|shell|snapshot|repos)[/\\]|service\.json/.test(p))).toEqual([]);
    const everything = storeText(t.store.paths.root);
    for (const secret of [...PLANTED_SECRETS, 'SECRET-NEVER-READ-service']) expect(everything).not.toContain(secret);
  });

  it('keeps every statement to the allowed tables, none of them a forbidden one', () => {
    for (const statement of Object.values(OPENCODE_SQL)) {
      const tables = tablesNamed(statement);
      expect(tables.length).toBeGreaterThan(0);
      for (const table of tables) expect(READ_TABLES).toContain(table);
    }
    expect(READ_TABLES.filter((table) => NEVER_READ.opencode.tables.includes(table))).toEqual([]);
    expect(tablesNamed('select * from `credential` join account on 1 = 1')).toEqual(['credential', 'account']);
  });

  it('reads rows still in the write-ahead log while the database file itself is untouched', async () => {
    const { folderB, dbPath } = layOpenCodeHome(home);
    const before = fs.statSync(dbPath).mtimeMs;
    const db = new DatabaseSync(dbPath);
    try {
      addSession(db, { id: 'ses_dddddddddddddddddddddddddd', projectId: 'proj-b', directory: folderB, title: 'In the WAL', created: Date.UTC(2026, 11, 20, 12), updated: Date.UTC(2026, 11, 20, 12, 1) }, 'Still in the WAL?', 'Yes.');
      expect(fs.existsSync(`${dbPath}-wal`)).toBe(true);
      expect(fs.statSync(`${dbPath}-wal`).size).toBeGreaterThan(0);
      expect(fs.statSync(dbPath).mtimeMs).toBe(before);
      const summary = await createOpenCodeImporter().run(t.context);
      expect(summary.counts.conversations).toBe(4);
      expect(t.store.index.conversation('opencode:ses_dddddddddddddddddddddddddd')).toMatchObject({ title: 'In the WAL', folderId: folderId(folderB) });
    } finally {
      db.close();
    }
  });

  it('adds only what is new on a second run, and re-imports a session that grew', async () => {
    const { dbPath } = layOpenCodeHome(home);
    await createOpenCodeImporter().run(t.context);
    const again = await createOpenCodeImporter().run(t.context);
    expect(again.counts).toEqual({ conversations: 0, notes: 0, instructions: 0, skills: 0, mcpServers: 2 });
    expect(again.skipped).toBe(6);
    const db = new DatabaseSync(dbPath);
    try {
      addTurn(db, FAKE_SESSIONS.b, 'b2', Date.UTC(2026, 11, 20, 11, 30), 'And one more thing', 'Done.');
    } finally {
      db.close();
    }
    const third = await createOpenCodeImporter().run(t.context);
    expect(third.counts.conversations).toBe(1);
    expect(third.skipped).toBe(5);
    expect(t.store.index.listConversations().total).toBe(3);
    expect(t.store.index.turns(`opencode:${FAKE_SESSIONS.b}`)).toHaveLength(4);
    expect(t.store.index.conversation(`opencode:${FAKE_SESSIONS.b}`)?.endedAt).toBe('2026-12-20T11:30:02.100Z');
  });

  it('counts a session that cannot be read as one error and goes on', async () => {
    const { dbPath } = layOpenCodeHome(home);
    const db = new DatabaseSync(dbPath);
    try {
      db.prepare('update session_message set data = ? where session_id = ?').run('not json', FAKE_SESSIONS.b);
    } finally {
      db.close();
    }
    const summary = await createOpenCodeImporter().run(t.context);
    expect(summary.errors).toEqual([]);
    expect(summary.counts.conversations).toBe(3);
    expect(t.store.index.turns(`opencode:${FAKE_SESSIONS.b}`).map((turn) => turn.role)).toEqual(['assistant']);
    expect(t.store.index.conversation(`opencode:${FAKE_SESSIONS.b}`)?.title).toBe('Untitled conversation');
  });

  it('counts a broken database as one error, and still brings the config, with no project folders known to keep an instruction file out', async () => {
    layOpenCodeHome(home);
    home.file('.local/share/opencode/opencode.db', 'not a database at all');
    fs.rmSync(path.join(home.root, '.local/share/opencode/opencode.db-wal'), { force: true });
    fs.rmSync(path.join(home.root, '.local/share/opencode/opencode.db-shm'), { force: true });
    const summary = await createOpenCodeImporter().run(t.context);
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0].path).toBe(path.join(home.root, '.local/share/opencode/opencode.db'));
    expect(summary.counts).toMatchObject({ conversations: 0, instructions: 3, skills: 1, mcpServers: 2 });
  });

  it('stops at the next session when cancelled, saying so', async () => {
    layOpenCodeHome(home);
    t.cancel();
    const summary = await createOpenCodeImporter().run(t.context);
    expect(summary.cancelled).toBe(true);
    expect(summary.counts.conversations).toBe(0);
  });

  it('keeps a proposal adopted on an earlier run', async () => {
    layOpenCodeHome(home);
    await createOpenCodeImporter().run(t.context);
    t.store.adoptProposal('opencode:docs', 'connector-7');
    await createOpenCodeImporter().run(t.context);
    expect(t.store.proposals('opencode').find((p) => p.name === 'docs')?.adoptedAs).toBe('connector-7');
  });

  it('imports the recorded 2.5.1 database as it was', async () => {
    const fixtureHome = { root: FIXTURE } as FakeHome;
    const ft = fakeContext(fixtureHome);
    try {
      expect(ft.context.homes).toMatchObject({ opencodeData: path.join(FIXTURE, '.local', 'share', 'opencode'), opencodeConfig: path.join(FIXTURE, '.config', 'opencode') });
      const info = await createOpenCodeImporter().detect(ft.context.homes);
      expect(info.counts).toEqual({ conversations: 1, notes: 0, instructions: 0, skills: 0, mcpServers: 2 });
      const summary = await createOpenCodeImporter().run(ft.context);
      expect(summary).toMatchObject({ counts: { conversations: 1, notes: 0, instructions: 0, skills: 0, mcpServers: 2 }, errors: [], cancelled: false });
      const [conversation] = ft.store.index.listConversations().items;
      expect(conversation).toMatchObject({ id: 'opencode:ses_d87997081ffeBWM04iWk1DSR7n', title: 'Greeting', model: 'opencode/big-pickle', turns: 6, folderId: folderId('/Users/fixture'), startedAt: '2026-12-15T06:31:57.075Z', endedAt: '2026-12-15T06:33:25.740Z' });
      const turns = ft.store.index.turns(conversation.id);
      expect(turns.map((turn) => turn.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant']);
      expect(turns[0].text).toBe('hi');
      expect(turns[1].text).toBe('Hi! How can I help you today?');
      expect(ft.store.index.eventCount(conversation.id)).toBe(0);
      expect(ft.store.proposals('opencode').map((p) => p.name)).toEqual(['docs', 'fs']);
      expect(ft.logs.filter((l) => l.event === 'instruction entry not copied').map((l) => l.fields?.why)).toEqual(['missing', 'glob']);
      expect(fs.existsSync(path.join(FIXTURE, '.local', 'share', 'opencode', 'opencode.db-wal'))).toBe(false);
    } finally {
      ft.cleanup();
    }
  });
});

describe('OpenCode sessions', () => {
  const session = { id: 'ses_x', project_id: 'p', parent_id: null, directory: '/w', title: null, version: '2.5.1', agent: 'build', model: null, cost: 0, tokens_input: 0, tokens_output: 0, tokens_reasoning: 0, tokens_cache_read: 0, tokens_cache_write: 0, time_created: 1_700_000_000_000, time_updated: 1_700_000_100_000 };
  const message = (id: string, type: string, data: unknown) => ({ id, type, seq: 1, time_created: 1_700_000_000_000, time_updated: 1_700_000_000_000, data: JSON.stringify(data) });
  const part = (message_id: string, ordinal: number, data: Record<string, unknown>) => ({ message_id, ordinal, type: String(data.type), call_id: null, time_created: 1_700_000_001_000, time_updated: 1_700_000_001_000, data: JSON.stringify(data) });

  it('reads OpenCode 1 parts too: a user text part, a tool with callID and output, steps dropped', () => {
    const rows = {
      session,
      messages: [
        { message: message('m1', 'user', { role: 'user', time: { created: 1 } }), parts: [part('m1', 0, { type: 'text', text: 'Run it' })] },
        {
          message: message('m2', 'assistant', { role: 'assistant', modelID: 'gpt', providerID: 'openai' }),
          parts: [
            part('m2', 0, { type: 'step-start' }),
            part('m2', 1, { type: 'tool', callID: 'c1', tool: 'bash', state: { status: 'completed', input: { command: 'make' }, output: 'ok', title: 'make', metadata: { exit: 0 }, time: { start: 1, end: 5 } } }),
            part('m2', 2, { type: 'tool', callID: 'c2', tool: 'write', state: { status: 'error', input: { filePath: 'x.txt' }, error: 'permission denied by policy', time: { start: 1, end: 2 } } }),
            part('m2', 3, { type: 'text', text: 'Done' }),
            part('m2', 4, { type: 'step-finish', reason: 'stop', cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } } }),
          ],
        },
      ],
    };
    const record = convertSession(rows, { id: 'opencode:ses_x', folderId: 'f', rawPath: null });
    expect(record.turns.map((t) => [t.role, t.text])).toEqual([['user', 'Run it'], ['assistant', 'Done']]);
    expect(record.events.map((e) => e.event)).toEqual([
      { type: 'command', status: 'started', id: 'c1', command: 'make' },
      { type: 'command', status: 'finished', id: 'c1', command: 'make', exitCode: 0, output: 'ok' },
      { type: 'tool', status: 'refused', tool: 'write', text: 'permission denied by policy' },
    ]);
    expect(record.conversation).toMatchObject({ title: 'Run it', model: null, startedAt: '2023-11-14T22:13:20.000Z' });
  });

  it('makes relative file paths absolute in the session folder, and names a refused command', () => {
    const rows = {
      session,
      messages: [{
        message: message('m1', 'assistant', {}),
        parts: [
          part('m1', 0, { type: 'tool', id: 'c1', name: 'read', state: { status: 'completed', input: { filePath: 'src/a.ts' }, content: [{ type: 'text' as const, text: '...' }] }, time: { created: 1 } }),
          part('m1', 1, { type: 'tool', id: 'c2', name: 'bash', state: { status: 'error', input: { command: 'rm -rf /' }, error: { type: 'permission', message: 'The user rejected permission to use this specific tool call.' } }, time: { created: 1 } }),
          part('m1', 2, { type: 'tool', id: 'c3', name: 'edit', state: { status: 'completed', input: {}, content: [], metadata: { files: [{ file: 'b.ts' }, { file: '/abs/c.ts' }] } }, time: { created: 1 } }),
        ],
      }],
    };
    const record = convertSession(rows, { id: 'opencode:ses_x', folderId: 'f', rawPath: null });
    expect(record.events.map((e) => e.event)).toEqual([
      { type: 'file_read', path: '/w/src/a.ts' },
      { type: 'command', status: 'refused', id: 'c2', command: 'rm -rf /', text: 'The user rejected permission to use this specific tool call.' },
      { type: 'file_edit', path: '/w/b.ts' },
      { type: 'file_edit', path: '/abs/c.ts' },
    ]);
    expect(record.conversation.title).toBe('Untitled conversation');
  });

  it('names the model from the session or the first answer', () => {
    expect(modelName('{"id":"big-pickle","providerID":"opencode"}')).toBe('opencode/big-pickle');
    expect(modelName('claude-fable-5-1')).toBe('claude-fable-5-1');
    expect(modelName(null)).toBeNull();
    const rows = { session, messages: [{ message: message('m1', 'assistant', { model: { modelID: 'gpt-5', providerID: 'openai' } }), parts: [part('m1', 0, { type: 'text', text: 'Hi' })] }] };
    expect(convertSession(rows, { id: 'x', folderId: 'f', rawPath: null }).conversation.model).toBe('openai/gpt-5');
  });
});

describe('the OpenCode config', () => {
  it('reads JSON with comments and trailing commas', () => {
    expect(parseJsonc('{\n  // a comment\n  "a": [1, 2,], /* block */ "b": "x // not a comment", "c": "y,}",\n}')).toEqual({ a: [1, 2], b: 'x // not a comment', c: 'y,}' });
    expect(() => parseJsonc('{')).toThrow();
  });

  it('takes the servers under mcp.servers, or straight under mcp as OpenCode 1 had them', () => {
    expect(configProposals({ mcp: { servers: { a: { type: 'local', command: ['npx', 'a'] }, b: { type: 'remote', url: 'https://b' }, c: { type: 'local' } } } }, '/c').map((p) => [p.name, p.command ?? p.url, p.args])).toEqual([['a', 'npx', ['a']], ['b', 'https://b', undefined]]);
    expect(configProposals({ mcp: { a: { type: 'local', command: ['a'], environment: { K: 1 } } } }, '/c')[0]).toMatchObject({ command: 'a', args: [], env: { K: '1' } });
    expect(configProposals('nope', '/c')).toEqual([]);
    expect(configProposals({ mcp: null }, '/c')).toEqual([]);
  });

  it('copies only the absolute instruction files outside every project folder', () => {
    const notes: string[] = [];
    const files = globalInstructionFiles(['~/rules.md', '/etc/rules.md', '/p/AGENTS.md', 'CONTRIBUTING.md', 'docs/*.md', 'https://x/y.md', '/gone.md'], '/home', ['/p'], (f) => f !== '/gone.md', (entry, why) => notes.push(`${entry}: ${why}`));
    expect(files).toEqual(['/home/rules.md', '/etc/rules.md']);
    expect(notes).toEqual(['/p/AGENTS.md: in a project folder', 'CONTRIBUTING.md: relative', 'docs/*.md: glob', 'https://x/y.md: url', '/gone.md: missing']);
  });

  it('is found through the homes the app computes', () => {
    const homes = agentHomes({ XDG_DATA_HOME: '/xdg/data', XDG_CONFIG_HOME: '/xdg/config' }, '/home/p');
    expect(homes.opencodeData).toBe('/xdg/data/opencode');
    expect(homes.opencodeConfig).toBe('/xdg/config/opencode');
  });
});
