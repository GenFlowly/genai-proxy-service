import fs from 'fs';
import path from 'path';
import { codexProposals, createCodexImporter, parseToml } from './codex';
import { titleFrom } from './types';
import { CODEX_THREADS, layCodexHome } from '../../../test/agent-data/fakeCodexHome';
import { FakeHome } from '../../../test/agent-data/fakeHomes';
import { fakeContext } from '../../../test/agent-data/fakeStore';
import { folderId } from '../paths';
import { agentHomes } from '../../agentHomes';

const FIXTURE = path.resolve(__dirname, '../../../test/fixtures/agent-data/codex/0.177.4');

describe('the Codex importer', () => {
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
    layCodexHome(home);
    const info = await createCodexImporter().detect(t.context.homes);
    expect(info).toEqual({ vendor: 'codex', found: true, path: path.join(home.root, '.codex'), counts: { conversations: 3, notes: 3, instructions: 1, skills: 1, mcpServers: 2 } });
    expect((await createCodexImporter().detect({ ...t.context.homes, codex: '/nowhere' })).found).toBe(false);
    const other = new FakeHome();
    try {
      layCodexHome(other, { stateVersion: 6 });
      const pinned = await createCodexImporter().detect(agentHomes({}, other.root, true));
      expect(pinned.counts.conversations).toBe(4);
      expect(pinned.note).toContain('state_6.sqlite');
    } finally {
      other.remove();
    }
  });

  it('imports every thread into its folder, the older rollout no thread names, the memories, AGENTS.md, the skill and the MCP servers', async () => {
    const { folderA, folderB, codex } = layCodexHome(home);
    const summary = await createCodexImporter().run(t.context);
    expect(summary).toMatchObject({ vendor: 'codex', counts: { conversations: 4, notes: 3, instructions: 1, skills: 1, mcpServers: 2 }, skipped: 0, errors: [], cancelled: false });

    const a = t.store.index.listConversations({ folderId: folderId(folderA) });
    expect(a.items.map((c) => c.title)).toEqual(['Hello, declined', titleFrom('Create a file hello.txt containing the word hi using apply_patch, then run ls and tell me what files you see.', '')]);
    expect(a.items[0]).toMatchObject({ vendor: 'codex', vendorId: CODEX_THREADS.declined, model: 'gpt-6.3-astra', turns: 3, startedAt: '2026-12-20T11:00:00.000Z', endedAt: '2026-12-20T11:00:13.000Z' });
    expect(t.store.index.turns(a.items[0].id).map((turn) => [turn.role, turn.text])).toEqual([
      ['user', 'Create a file hello.txt containing the word hi, then say done.'],
      ['assistant', 'I’ll create `hello.txt` with `apply_patch`, then run `ls`.'],
      ['assistant', 'Couldn’t create `hello.txt` because write approval failed.'],
    ]);
    expect(t.store.index.events(a.items[0].id).map((e) => e.event)).toEqual([
      { type: 'command', status: 'started', id: 'exec-d1', command: 'printf hi > hello.txt && cat hello.txt' },
      { type: 'command', status: 'refused', id: 'exec-d1', command: 'printf hi > hello.txt && cat hello.txt', text: 'Codex declined to run it.' },
      { type: 'tool', status: 'refused', tool: 'apply_patch', text: `${folderA}/hello.txt` },
    ]);
    expect(t.store.index.events(a.items[1].id).map((e) => e.event)).toEqual([
      { type: 'file_edit', path: `${folderA}/hello.txt` },
      { type: 'command', status: 'started', id: 'exec-c1', command: 'ls' },
      { type: 'command', status: 'finished', id: 'exec-c1', command: 'ls', exitCode: 0, output: 'hello.txt\nnotes.txt\n' },
    ]);

    const b = t.store.index.listConversations({ folderId: folderId(folderB) });
    expect(b.items.map((c) => [c.vendorId, c.title, c.model])).toEqual([
      [CODEX_THREADS.legacy, 'Run the tests and fix what fails.', null],
      [CODEX_THREADS.moved, 'Read notes.txt and tell me its second line.', 'gpt-6.3-astra'],
    ]);
    expect(t.store.index.turns(b.items[0].id).map((turn) => turn.text)).toEqual(['Run the tests and fix what fails.', 'Fixed: a.ts compared the wrong field.']);
    expect(t.store.index.events(b.items[0].id).map((e) => e.event)).toEqual([
      { type: 'command', status: 'started', id: 'call_s1', command: 'npm test' },
      { type: 'command', status: 'finished', id: 'call_s1', command: 'npm test', exitCode: 1, output: 'FAIL src/a.test.ts\n1 failed' },
      { type: 'file_edit', path: `${folderB}/src/a.ts` },
      { type: 'mcp_call', status: 'used', server: 'grafana', tool: 'mcp__grafana__query', arguments: '{"q":"up"}', text: '{"content":[{"type":"text","text":"1"}]}' },
      { type: 'command', status: 'started', id: 'call_l1', command: 'npm test' },
      { type: 'command', status: 'finished', id: 'call_l1', command: 'npm test', exitCode: 0, output: '1 passed' },
    ]);
    const recordB = t.store.workspace(folderB);
    const movedRaw = path.join(recordB.dir, 'history', 'codex', `rollout-2026-12-20T12-00-00-${CODEX_THREADS.moved}.jsonl`);
    expect(b.items[1].rawPath).toBe(movedRaw);
    expect(fs.readFileSync(movedRaw, 'utf8')).toBe(fs.readFileSync(path.join(codex, 'sessions/2026/12/20', `rollout-2026-12-20T12-00-00-${CODEX_THREADS.moved}.jsonl`), 'utf8'));

    const recordA = t.store.workspace(folderA);
    const notesA = t.store.listNotes(t.store.notesDir(recordA, 'memory'));
    expect(notesA.map((n) => [n.name, n.description, n.source])).toEqual([[
      titleFrom('Create a file hello.txt containing the word hi using apply_patch, then run ls and tell me what files you see.', ''),
      'Added hello.txt and listed the folder.',
      `codex ${path.join(codex, 'memories_1.sqlite')}#${CODEX_THREADS.shipped}`,
    ]]);
    expect(fs.readFileSync(notesA[0].path, 'utf8')).toContain('\n---\n# Memory\n\nThe website project keeps notes in notes.txt');
    const globalNotes = t.store.listNotes(t.store.notesDir(t.store.global, 'memory'));
    expect(globalNotes.map((n) => n.name).sort()).toEqual(['Codex thread 0199aaaa', 'MEMORY']);
    const forgotten = globalNotes.find((n) => n.name.startsWith('Codex thread'))!;
    expect(forgotten.description).toHaveLength(200);
    expect(forgotten.description.endsWith('…')).toBe(true);
    expect(t.store.listNotes(t.store.notesDir(t.store.global, 'instructions'))[0]).toMatchObject({ name: 'AGENTS.md', description: "Codex's global instructions" });
    expect(t.store.listSkills(path.join(t.store.global.dir, 'skills'))).toEqual(['deploy']);
    expect(fs.existsSync(path.join(t.store.global.dir, 'skills', 'deploy', 'scripts', 'deploy.sh'))).toBe(true);
    expect(fs.readFileSync(path.join(t.store.global.dir, 'skills', 'deploy', '.unbiase-source'), 'utf8')).toBe(`codex ${path.join(codex, 'skills', 'deploy')}\n`);
    expect(t.store.proposals('codex')).toEqual([
      { id: 'codex:grafana', vendor: 'codex', name: 'grafana', sourcePath: path.join(codex, 'config.toml'), command: 'npx', args: ['-y', 'grafana-mcp'], env: { GRAFANA_TOKEN: 'glsa_FAKE_TOKEN', GRAFANA_URL: 'https://grafana.example.com' } },
      { id: 'codex:docs', vendor: 'codex', name: 'docs', sourcePath: path.join(codex, 'config.toml'), url: 'https://mcp.example.com/docs', headers: { 'X-Client': 'unbiase' } },
    ]);
    expect(t.logs.find((l) => l.event === 'codex config read')?.fields).toMatchObject({ model: 'gpt-5.6-sol', effort: 'low', mcpServers: 2 });
    expect(t.progress.at(-1)).toMatchObject({ vendor: 'codex', phase: 'done', done: 4, total: 4 });
  });

  it('never opens the sign-in, the logs, the caches or the lock files, and the copies hold none of their contents', async () => {
    layCodexHome(home);
    const opened: string[] = [];
    const realOpen = fs.openSync;
    const realRead = fs.readFileSync;
    const realStream = fs.createReadStream;
    const realCopy = fs.copyFileSync;
    const spies = [
      jest.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => { opened.push(String(args[0])); return realOpen(...args); }),
      jest.spyOn(fs, 'readFileSync').mockImplementation((...args: Parameters<typeof fs.readFileSync>) => { opened.push(String(args[0])); return realRead(...args); }),
      jest.spyOn(fs, 'createReadStream').mockImplementation((...args: Parameters<typeof fs.createReadStream>) => { opened.push(String(args[0])); return realStream(...args); }),
      jest.spyOn(fs, 'copyFileSync').mockImplementation((...args: Parameters<typeof fs.copyFileSync>) => { opened.push(String(args[0])); return realCopy(...args); }),
    ];
    let summary;
    try {
      summary = await createCodexImporter().run(t.context);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(summary.errors).toEqual([]);
    const forbidden = opened.filter((p) => /auth\.json|logs_2\.sqlite|models_cache|\/\.tmp\/|shell_snapshots|installation_id|slash_command_usage|version\.json|skills\/\.system/.test(p));
    expect(forbidden).toEqual([]);
    const everything = fs.readdirSync(t.store.paths.root, { recursive: true }).map(String)
      .filter((p) => fs.statSync(path.join(t.store.paths.root, p)).isFile() && !p.endsWith('.sqlite') && !p.includes('index.sqlite'))
      .map((p) => fs.readFileSync(path.join(t.store.paths.root, p), 'utf8')).join('\n');
    expect(everything).not.toContain('SECRET-NEVER-READ');
    expect(everything).not.toContain('acct_person');
    const spoken = t.store.index.listConversations().items.flatMap((c) => t.store.index.turns(c.id).map((turn) => turn.text)).join('\n');
    expect(spoken).not.toContain('NOT-A-TURN');
    expect(spoken).not.toContain('environment_context');
  });

  it('adds only what is new on a second run, keeps adopted proposals, and picks up a grown rollout', async () => {
    const { codex } = layCodexHome(home);
    await createCodexImporter().run(t.context);
    t.store.adoptProposal('codex:docs', 'server-1');
    const again = await createCodexImporter().run(t.context);
    expect(again.counts).toEqual({ conversations: 0, notes: 0, instructions: 0, skills: 0, mcpServers: 2 });
    expect(again.skipped).toBe(9);
    expect(again.errors).toEqual([]);
    expect(t.store.proposals('codex').find((p) => p.id === 'codex:docs')?.adoptedAs).toBe('server-1');
    const file = path.join(codex, 'sessions/2026/12/20', `rollout-2026-12-20T10-00-00-${CODEX_THREADS.shipped}.jsonl`);
    fs.appendFileSync(file, JSON.stringify({ timestamp: '2026-12-20T10:30:00.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'And one more thing' }] } }) + '\n');
    const third = await createCodexImporter().run(t.context);
    expect(third.counts.conversations).toBe(1);
    expect(t.store.index.listConversations().total).toBe(4);
    expect(t.store.index.turns(`codex:${CODEX_THREADS.shipped}`)).toHaveLength(4);
  });

  it('imports everything but the threads of a Codex whose database it does not know, counting the database as one error', async () => {
    layCodexHome(home, { stateVersion: 6 });
    const summary = await createCodexImporter().run(t.context);
    expect(summary.errors).toEqual([{ path: path.join(home.root, '.codex', 'state_6.sqlite'), code: 'CODEX_DB_VERSION_UNSUPPORTED' }]);
    expect(summary.counts).toEqual({ conversations: 4, notes: 3, instructions: 1, skills: 1, mcpServers: 2 });
    expect(t.store.index.conversation(`codex:${CODEX_THREADS.declined}`)).toMatchObject({ title: 'Create a file hello.txt containing the word hi, then say done.', folderId: folderId(home.project('website')) });
    expect(t.store.listNotes(t.store.notesDir(t.store.global, 'memory'))).toHaveLength(3);
  });

  it('counts a thread whose rollout is gone as an error and goes on', async () => {
    layCodexHome(home, { missingRollout: true });
    const summary = await createCodexImporter().run(t.context);
    expect(summary.counts.conversations).toBe(4);
    expect(summary.errors).toEqual([{ path: expect.stringContaining('rollout-2026-12-19T09-00-00'), code: 'CODEX_ROLLOUT_MISSING' }]);
    expect(t.progress.at(-1)).toMatchObject({ done: 5, total: 5 });
  });

  it('stops at the next file when cancelled, saying so', async () => {
    layCodexHome(home);
    t.cancel();
    const summary = await createCodexImporter().run(t.context);
    expect(summary.cancelled).toBe(true);
    expect(summary.counts.conversations).toBe(0);
  });

  it('puts a rollout with no folder under "other folders"', async () => {
    home.file('.codex/sessions/2026/12/20/rollout-2026-12-20T09-00-00-abc.jsonl', JSON.stringify({ timestamp: '2026-12-20T09:00:00.000Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Where am I' }] } }) + '\n');
    const summary = await createCodexImporter().run(t.context);
    expect(summary.counts.conversations).toBe(1);
    expect(t.store.index.listConversations().items[0]).toMatchObject({ folderId: 'other', vendorId: 'abc', title: 'Where am I' });
  });

  it('imports the recorded codex-cli 0.177.4 home', async () => {
    const context = { ...t.context, homes: agentHomes({}, FIXTURE, true) };
    const info = await createCodexImporter().detect(context.homes);
    expect(info.counts).toEqual({ conversations: 3, notes: 0, instructions: 0, skills: 0, mcpServers: 1 });
    const summary = await createCodexImporter().run(context);
    expect(summary).toMatchObject({ counts: { conversations: 3, notes: 0, instructions: 0, skills: 0, mcpServers: 1 }, skipped: 0, errors: [] });
    const folder = folderId('/Users/fixture/proj');
    const list = t.store.index.listConversations({ folderId: folder });
    expect(list.items.map((c) => [c.vendorId, c.turns, c.model])).toEqual([
      ['01a29be1-f650-7c80-9508-72e50301896b', 3, 'gpt-6.3-astra'],
      ['01a29be1-9a78-7e33-881b-73d191b00a37', 3, 'gpt-6.3-astra'],
      ['01a29be0-74f3-7f82-8b52-f1bd744f2b7f', 3, 'gpt-6.3-astra'],
    ]);
    expect(list.items[1]).toMatchObject({ title: titleFrom('Create a file hello.txt containing the word hi using apply_patch, then run ls and tell me what files you see.', ''), startedAt: '2026-12-22T03:53:03.388Z', endedAt: '2026-12-22T03:53:10.786Z' });
    expect(t.store.index.turns(list.items[1].id).map((turn) => [turn.role, turn.text])).toEqual([
      ['user', 'Create a file hello.txt containing the word hi using apply_patch, then run ls and tell me what files you see.'],
      ['assistant', 'I’ll create `hello.txt` with `apply_patch`, then run `ls` to check the directory.'],
      ['assistant', 'Created `hello.txt` containing `hi` using `apply_patch`.\n\n`ls` shows:\n```text\nhello.txt\nnotes.txt\n```'],
    ]);
    expect(t.store.index.events(list.items[1].id).map((e) => e.event)).toEqual([
      { type: 'file_edit', path: '/Users/fixture/proj/hello.txt' },
      { type: 'command', status: 'started', id: 'exec-54f87de8-ea6b-4f18-a137-513d67e28812', command: 'ls' },
      { type: 'command', status: 'finished', id: 'exec-54f87de8-ea6b-4f18-a137-513d67e28812', command: 'ls', exitCode: 0, output: 'hello.txt\nnotes.txt\n' },
    ]);
    expect(t.store.index.events(list.items[2].id).map((e) => e.event)).toEqual([
      { type: 'command', status: 'started', id: 'exec-ed453284-3930-4436-a9f7-17b76ec0a805', command: 'printf hi > hello.txt && cat hello.txt' },
      { type: 'command', status: 'finished', id: 'exec-ed453284-3930-4436-a9f7-17b76ec0a805', command: 'printf hi > hello.txt && cat hello.txt', exitCode: 1, output: '' },
      { type: 'tool', status: 'refused', tool: 'apply_patch', text: '/Users/fixture/proj/hello.txt' },
    ]);
    expect(t.store.index.events(list.items[0].id).map((e) => e.event)).toEqual([
      { type: 'command', status: 'started', id: 'exec-dcb8864b-b900-4674-bd84-2f814312be8f', command: "sed -n '2p' notes.txt" },
      { type: 'command', status: 'finished', id: 'exec-dcb8864b-b900-4674-bd84-2f814312be8f', command: "sed -n '2p' notes.txt", exitCode: 0, output: 'beta\n' },
    ]);
    expect(t.store.proposals('codex').map((p) => [p.name, p.url])).toEqual([['docs', 'https://mcp.example.com/docs']]);
    expect(fs.readFileSync(list.items[0].rawPath!, 'utf8')).toBe(fs.readFileSync(path.join(FIXTURE, '.codex/sessions/2026/12/21/rollout-2026-12-21T19-53-27-01a29be1-f650-7c80-9508-72e50301896b.jsonl'), 'utf8'));
    expect(fs.existsSync(path.join(FIXTURE, '.codex', 'auth.json'))).toBe(false);
  });
});

describe('Codex config.toml', () => {
  it('reads the subset Codex writes: tables, dotted keys, strings, numbers, arrays over lines and inline tables', () => {
    const parsed = parseToml([
      '# top',
      'model = "gpt-5.6-sol" # trailing',
      'model_reasoning_effort = \'low\'',
      'number = 1_000',
      'negative = -2.5',
      'flag = true',
      'multi = """',
      'line one',
      'line two"""',
      'escaped = "tab\\there \\"quoted\\" \\u00e9"',
      'dotted.key.here = 1',
      '',
      '[profiles."my profile"]',
      'model = "x"',
      '',
      '[[projects]]',
      'path = "/a"',
      '[[projects]]',
      'path = "/b"',
      '',
      '[mcp_servers.one]',
      'command = "npx"',
      'args = [',
      '  "-y", # first',
      '  "pkg",',
      ']',
      'env = { A = "1", "B-C" = \'2\' }',
      'nested = { inner = { deep = true }, list = [1, [2, 3]] }',
      'this line is not toml at all',
      'after = "still read"',
      '[mcp_servers.one.http_headers]',
      'X = "y"',
    ].join('\n'));
    expect(parsed).toEqual({
      model: 'gpt-5.6-sol',
      model_reasoning_effort: 'low',
      number: 1000,
      negative: -2.5,
      flag: true,
      multi: 'line one\nline two',
      escaped: 'tab\there "quoted" é',
      dotted: { key: { here: 1 } },
      profiles: { 'my profile': { model: 'x' } },
      projects: [{ path: '/a' }, { path: '/b' }],
      mcp_servers: { one: { command: 'npx', args: ['-y', 'pkg'], env: { A: '1', 'B-C': '2' }, nested: { inner: { deep: true }, list: [1, [2, 3]] }, after: 'still read', http_headers: { X: 'y' } } },
    });
    expect(parseToml('')).toEqual({});
    expect(parseToml('broken = "never closed')).toEqual({});
  });

  it('takes only the MCP servers that name a command or a URL', () => {
    const proposals = codexProposals('model = "m"\n[mcp_servers.a]\ncommand = "npx"\n[mcp_servers.b]\nurl = "https://b"\nhttp_headers = { Authorization = "Bearer x" }\n[mcp_servers.c]\nenabled = false\n', '/c.toml');
    expect(proposals).toEqual([
      { id: 'codex:a', vendor: 'codex', name: 'a', sourcePath: '/c.toml', command: 'npx', args: [] },
      { id: 'codex:b', vendor: 'codex', name: 'b', sourcePath: '/c.toml', url: 'https://b', headers: { Authorization: 'Bearer x' } },
    ]);
    expect(codexProposals('nothing = 1', '/c.toml')).toEqual([]);
  });
});
