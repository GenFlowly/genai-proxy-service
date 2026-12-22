import fs from 'fs';
import path from 'path';
import { claudeJsonProposals, createClaudeCodeImporter } from './claudeCode';
import { ClaudeTranscript, spokenText } from './claudeTranscript';
import { FakeHome, layClaudeCodeHome } from '../../../test/agent-data/fakeHomes';
import { fakeContext } from '../../../test/agent-data/fakeStore';
import { folderId } from '../paths';

describe('the Claude Code importer', () => {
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
    layClaudeCodeHome(home);
    const info = await createClaudeCodeImporter().detect(t.context.homes);
    expect(info).toEqual({ vendor: 'claude-code', found: true, path: path.join(home.root, '.claude'), counts: { conversations: 3, notes: 2, instructions: 1, skills: 1, mcpServers: 2 } });
    expect((await createClaudeCodeImporter().detect({ ...t.context.homes, claudeCode: '/nowhere' })).found).toBe(false);
  });

  it('imports every transcript into its folder, the memory, CLAUDE.md, the skill and the MCP servers', async () => {
    const { folderA, folderB } = layClaudeCodeHome(home);
    const summary = await createClaudeCodeImporter().run(t.context);
    expect(summary).toMatchObject({ vendor: 'claude-code', counts: { conversations: 3, notes: 2, instructions: 1, skills: 1, mcpServers: 2 }, skipped: 0, errors: [], cancelled: false });

    const a = t.store.index.listConversations({ folderId: folderId(folderA) });
    expect(a.items.map((c) => c.title)).toEqual(['Add a README section', 'Flaky retrieval test']);
    expect(a.items[1]).toMatchObject({ vendor: 'claude-code', vendorId: '11111111-1111-4111-8111-111111111111', model: 'claude-fable-5-1', turns: 3, startedAt: '2026-12-20T10:00:00.000Z', endedAt: '2026-12-20T10:07:00.000Z' });
    expect(t.store.index.turns(a.items[1].id).map((turn) => [turn.role, turn.text])).toEqual([
      ['user', 'Fix the flaky test in retrieval'],
      ['assistant', "I'll look at the test."],
      ['assistant', 'Fixed: the test waited on the wrong port.'],
    ]);
    expect(t.store.index.events(a.items[1].id).map((e) => e.event)).toEqual([
      { type: 'file_read', path: `${folderA}/tests/test_x.py` },
      { type: 'command', status: 'started', id: 't-2', command: 'pytest tests/test_x.py' },
      { type: 'command', status: 'finished', id: 't-2', command: 'pytest tests/test_x.py', exitCode: 0, output: '1 passed' },
      { type: 'file_edit', path: `${folderA}/tests/test_x.py` },
    ]);
    const b = t.store.index.listConversations({ folderId: folderId(folderB) });
    expect(b.items[0].title).toBe('Why does the build fail?');
    expect(t.store.index.events(b.items[0].id).map((e) => e.event).find((e) => e.type === 'command' && e.status === 'finished')).toMatchObject({ exitCode: 1, output: 'FAILED' });

    const recordA = t.store.workspace(folderA);
    expect(fs.existsSync(path.join(recordA.dir, 'history', 'claude-code', '11111111-1111-4111-8111-111111111111.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(recordA.dir, 'history', 'claude-code', '22222222-2222-4222-8222-222222222222', 'subagents', 'agent-1.jsonl'))).toBe(true);
    expect(fs.readFileSync(a.items[1].rawPath!, 'utf8')).toBe(fs.readFileSync(path.join(home.root, '.claude', 'projects', FakeHome.slug(folderA), '11111111-1111-4111-8111-111111111111.jsonl'), 'utf8'));
    const notes = t.store.listNotes(t.store.notesDir(recordA, 'memory'));
    expect(notes.map((n) => n.name)).toEqual(['MEMORY', 'dev-ports']);
    expect(fs.readFileSync(notes[1].path, 'utf8')).toContain('metadata:\n  type: project\nsource: claude-code ');
    expect(t.store.listNotes(t.store.notesDir(t.store.global, 'instructions'))[0]).toMatchObject({ name: 'CLAUDE.md' });
    expect(t.store.listSkills(path.join(t.store.global.dir, 'skills'))).toEqual(['probe']);
    expect(fs.existsSync(path.join(t.store.global.dir, 'skills', 'probe', 'extra.txt'))).toBe(true);
    expect(t.store.proposals('claude-code').map((p) => ({ name: p.name, command: p.command, url: p.url, env: p.env }))).toEqual([
      { name: 'grafana', command: 'npx', url: undefined, env: { GRAFANA_TOKEN: 'glsa_FAKE_TOKEN' } },
      { name: 'docs', command: undefined, url: 'https://mcp.example.com/docs', env: undefined },
    ]);
    expect(fs.existsSync(t.store.rawPath(t.store.global, 'claude-code', 'history.jsonl'))).toBe(true);
    expect(t.progress.at(-1)).toMatchObject({ vendor: 'claude-code', phase: 'done', done: 3, total: 3 });
  });

  it('never opens a sign-in, a setting or a cache, and the copies hold none of their contents', async () => {
    layClaudeCodeHome(home);
    const opened: string[] = [];
    const realOpen = fs.openSync;
    const realRead = fs.readFileSync;
    const realStream = fs.createReadStream;
    const spyOpen = jest.spyOn(fs, 'openSync').mockImplementation((...args: Parameters<typeof fs.openSync>) => { opened.push(String(args[0])); return realOpen(...args); });
    const spyRead = jest.spyOn(fs, 'readFileSync').mockImplementation((...args: Parameters<typeof fs.readFileSync>) => { opened.push(String(args[0])); return realRead(...args); });
    const spyStream = jest.spyOn(fs, 'createReadStream').mockImplementation((...args: Parameters<typeof fs.createReadStream>) => { opened.push(String(args[0])); return realStream(...args); });
    try {
      await createClaudeCodeImporter().run(t.context);
    } finally {
      spyOpen.mockRestore();
      spyRead.mockRestore();
      spyStream.mockRestore();
    }
    const forbidden = opened.filter((p) => /\.credentials\.json|settings\.json|paste-cache|shell-snapshots/.test(p));
    expect(forbidden).toEqual([]);
    const everything = fs.readdirSync(t.store.paths.root, { recursive: true }).map(String).filter((p) => fs.statSync(path.join(t.store.paths.root, p)).isFile() && !p.endsWith('.sqlite') && !p.includes('index.sqlite'))
      .map((p) => fs.readFileSync(path.join(t.store.paths.root, p), 'utf8')).join('\n');
    expect(everything).not.toContain('SECRET-NEVER-READ');
    expect(everything).not.toContain('person@example.com');
  });

  it('adds only what is new on a second run, and picks up a grown transcript', async () => {
    const { folderA } = layClaudeCodeHome(home);
    await createClaudeCodeImporter().run(t.context);
    const again = await createClaudeCodeImporter().run(t.context);
    expect(again.counts).toEqual({ conversations: 0, notes: 0, instructions: 0, skills: 0, mcpServers: 2 });
    expect(again.skipped).toBe(7);
    const file = path.join(home.root, '.claude', 'projects', FakeHome.slug(folderA), '11111111-1111-4111-8111-111111111111.jsonl');
    fs.appendFileSync(file, JSON.stringify({ type: 'user', uuid: 'u-9', timestamp: '2026-12-20T10:30:00.000Z', cwd: folderA, message: { role: 'user', content: 'And one more thing' } }) + '\n');
    const third = await createClaudeCodeImporter().run(t.context);
    expect(third.counts.conversations).toBe(1);
    expect(t.store.index.listConversations().total).toBe(3);
    expect(t.store.index.turns('claude-code:11111111-1111-4111-8111-111111111111')).toHaveLength(4);
  });

  it('drops a line a writer is still on, skips a bad line, and goes on past a broken file', async () => {
    const { folderA } = layClaudeCodeHome(home, { secondProject: false });
    const slug = FakeHome.slug(folderA);
    home.file(`.claude/projects/${slug}/44444444-4444-4444-8444-444444444444.jsonl`, 'not json at all\n' + JSON.stringify({ type: 'user', cwd: folderA, timestamp: '2026-12-20T11:00:00.000Z', message: { role: 'user', content: 'Hello' } }) + '\n{"type":"assistant","message":{"content":[{"type":"text","text":"partial');
    const summary = await createClaudeCodeImporter().run(t.context);
    expect(summary.counts.conversations).toBe(3);
    expect(summary.errors).toEqual([]);
    expect(t.store.index.turns('claude-code:44444444-4444-4444-8444-444444444444').map((turn) => turn.text)).toEqual(['Hello']);
    expect(t.logs.find((l) => l.event === 'transcript lines skipped')?.fields).toMatchObject({ bad: 1 });
  });

  it('stops at the next file when cancelled, saying so', async () => {
    layClaudeCodeHome(home);
    t.cancel();
    const summary = await createClaudeCodeImporter().run(t.context);
    expect(summary.cancelled).toBe(true);
    expect(summary.counts.conversations).toBe(0);
  });

  it('puts a transcript with no folder under "other folders"', async () => {
    home.file('.claude/projects/-Users-p-gone/55555555-5555-4555-8555-555555555555.jsonl', JSON.stringify({ type: 'user', timestamp: '2026-12-20T11:00:00.000Z', message: { role: 'user', content: 'Where am I' } }) + '\n');
    await createClaudeCodeImporter().run(t.context);
    expect(t.store.index.listConversations().items[0].folderId).toBe('other');
  });
});

describe('Claude Code transcripts', () => {
  it('takes out what Claude Code added to the words', () => {
    expect(spokenText('Do it<system-reminder>\nsecret\n</system-reminder> now<local-command-caveat>x</local-command-caveat>')).toBe('Do it now');
    expect(spokenText('<task-notification>\n<task-id>x</task-id>\n</task-notification>\n\n<pasted_content id="a">go</pasted_content>')).toBe('go');
  });

  it('skips sidechain records and meta messages, and names MCP calls', () => {
    const transcript = new ClaudeTranscript();
    transcript.record({ type: 'user', isSidechain: true, message: { role: 'user', content: 'sub-agent prompt' } });
    transcript.record({ type: 'user', isMeta: true, message: { role: 'user', content: 'injected' } });
    transcript.record({ type: 'assistant', message: { model: 'm', content: [{ type: 'tool_use', id: 'x', name: 'mcp__grafana__query', input: { q: 'up' } }] } });
    transcript.record({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: '1' }] } });
    const record = transcript.toRecord('claude-code:z', 'z', 'other', null);
    expect(record.turns).toEqual([]);
    expect(record.events.map((e) => e.event)).toEqual([{ type: 'mcp_call', status: 'used', server: 'grafana', tool: 'mcp__grafana__query', arguments: '{"q":"up"}', text: '1' }]);
    expect(record.conversation.title).toBe('Untitled conversation');
  });

  it('reads only the MCP servers from ~/.claude.json', () => {
    const proposals = claudeJsonProposals(JSON.stringify({ oauthAccount: { emailAddress: 'x' }, mcpServers: { a: { command: 'npx', args: ['a'] }, bad: { nothing: true } }, projects: { '/p': { mcpServers: { a: { command: 'other' }, b: { url: 'https://b' } } } } }), '/j');
    expect(proposals.map((p) => [p.name, p.command ?? p.url])).toEqual([['a', 'npx'], ['b', 'https://b']]);
    expect(claudeJsonProposals('not json', '/j')).toEqual([]);
  });
});
