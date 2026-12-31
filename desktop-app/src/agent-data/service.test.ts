import fs from 'fs';
import os from 'os';
import path from 'path';
import { ImportJob } from './importJob';
import { importers } from './importers/registry';
import { vendorHomes } from './paths';
import { AgentDataService, ExistingServer, ImportRunning } from './service';
import { AgentDataStore } from './store';
import { TerminalSwitch } from './terminalSwitch';
import { AgentDataWatcher } from './watcher';
import { FakeHome, layClaudeCodeHome } from '../../test/agent-data/fakeHomes';
import { fakeContext } from '../../test/agent-data/fakeStore';

describe('the agent data service', () => {
  let home: FakeHome;
  let t: ReturnType<typeof fakeContext>;
  let existing: ExistingServer[];
  let reveal: jest.Mock;
  let trash: jest.Mock;
  let secrets: Record<string, string>;
  let opened: string[];
  let job: ImportJob;
  let watcher: AgentDataWatcher;
  let service: AgentDataService;

  beforeEach(() => {
    home = new FakeHome();
    t = fakeContext(home);
    existing = [];
    reveal = jest.fn();
    trash = jest.fn(async (target: string) => fs.rmSync(target, { recursive: true, force: true }));
    job = new ImportJob({ store: t.store, homes: () => t.context.homes, spawn: () => ({ send: () => undefined, onMessage: () => undefined, onExit: () => undefined, kill: () => undefined }), log: () => undefined });
    secrets = {};
    opened = [];
    const terminalSwitch = new TerminalSwitch({ store: t.store, homes: () => t.context.homes, shellFile: path.join(home.root, '.zshrc'), importRunning: () => job.active, log: () => undefined });
    watcher = new AgentDataWatcher({ folders: () => [], importVendor: async () => undefined, log: () => undefined, watch: (() => ({ close: () => undefined, on: () => undefined })) as unknown as typeof fs.watch });
    service = new AgentDataService({
      store: t.store, job, importers: importers(), homes: () => t.context.homes, reveal, trash, existingServers: async () => existing,
      setSecret: async (serverId, name, value) => { secrets[`${serverId}/${name}`] = value; },
      terminalSwitch, watcher, openPage: (p) => opened.push(p), log: () => undefined,
    });
  });
  afterEach(() => {
    t.cleanup();
    home.remove();
  });

  it('lists every vendor: what is there, what was imported, and a note for the ones not yet importable', async () => {
    layClaudeCodeHome(home);
    const before = await service.sources();
    expect(before.map((s) => [s.vendor, s.name, s.found])).toEqual([['claude-code', 'Claude Code', true], ['codex', 'Codex', false], ['opencode', 'OpenCode', false], ['cursor', 'Cursor', false]]);
    expect(before[0]).toMatchObject({ counts: { conversations: 3 }, imported: { conversations: 0 }, lastImportAt: null });
    expect(before[3].note).toContain('coming soon');
    await importers()['claude-code']!.run(t.context);
    t.store.recordImport({ vendor: 'claude-code', startedAt: 'a', finishedAt: '2026-12-21T12:00:00.000Z', counts: { conversations: 3, notes: 2, instructions: 1, skills: 1, mcpServers: 2 }, skipped: 0, errors: [], cancelled: false });
    const after = await service.sources();
    expect(after[0]).toMatchObject({ imported: { conversations: 3, notes: 2, instructions: 1, skills: 1 }, lastImportAt: '2026-12-21T12:00:00.000Z' });
  });

  it('sums up the folder, pages the conversations and opens one with a window of its turns', async () => {
    const { folderA } = layClaudeCodeHome(home);
    await importers()['claude-code']!.run(t.context);
    const summary = service.summary();
    expect(summary.root).toBe(t.store.paths.root);
    expect(summary.totals).toEqual({ conversations: 3, notes: 2, instructions: 1, skills: 1, mcpServers: 2 });
    const website = summary.workspaces.find((w) => w.path === fs.realpathSync(folderA))!;
    expect(website.counts).toMatchObject({ conversations: 2, notes: 2 });
    const page = await service.conversations({ folderId: website.id, limit: 1 });
    expect(page.total).toBe(2);
    const detail = service.conversation(page.items[0].id, { from: 1, to: 1 })!;
    expect(detail.turns).toHaveLength(1);
    expect(detail.turnCount).toBe(page.items[0].turns);
    expect(detail.eventCount).toBeGreaterThan(1);
    expect(service.conversation('claude-code:nope')).toBeNull();
    const notes = service.folderNotes(website.id)!;
    expect(notes.memory.map((n) => n.name)).toEqual(['MEMORY', 'dev-ports']);
    expect(service.deleteNote(notes.memory[1].path)).toBe(true);
    expect(service.folderNotes('no-such')).toBeNull();
    service.reveal();
    expect(reveal).toHaveBeenCalledWith(t.store.paths.root);
  });

  it('marks a proposal already in Unbiase AI by adoption, name, command or URL, and never shows a value', async () => {
    layClaudeCodeHome(home);
    await importers()['claude-code']!.run(t.context);
    existing = [{ kind: 'local', id: 'lms_9', name: 'Grafana', command: 'other', args: [] }];
    let proposals = await service.proposals();
    expect(proposals.map((p) => [p.name, p.adoptedAs, p.envKeys, p.headerKeys])).toEqual([['grafana', 'lms_9', ['GRAFANA_TOKEN'], []], ['docs', undefined, [], ['Authorization']]]);
    expect(JSON.stringify(proposals)).not.toContain('glsa_FAKE_TOKEN');
    existing = [{ kind: 'connector', id: 'con_1', name: 'Something', url: 'https://mcp.example.com/docs' }];
    proposals = await service.proposals();
    expect(proposals[1].adoptedAs).toBe('con_1');
    t.store.adoptProposal('claude-code:grafana', 'lms_1');
    existing = [];
    expect((await service.proposals())[0].adoptedAs).toBe('lms_1');
  });

  it('starts only vendors it can import, and refuses to remove while an import runs', () => {
    expect(service.startImport(['cursor', 'claude-code', 'claude-code'])).toEqual(['claude-code']);
    expect(service.status().running).toBe(true);
    expect(() => service.removeImported('claude-code')).toThrow(ImportRunning);
  });

  it('removes a vendor when nothing runs', async () => {
    layClaudeCodeHome(home);
    await importers()['claude-code']!.run(t.context);
    const removed = service.removeImported('claude-code');
    expect(removed.conversations).toBe(3);
    expect(service.summary().totals.conversations).toBe(0);
    expect((await service.sources())[0].imported.conversations).toBe(0);
  });

  it('plans and removes the originals, once per plan, never while an import runs', async () => {
    layClaudeCodeHome(home);
    await importers()['claude-code']!.run(t.context);
    const plan = service.planRemoveOriginals('claude-code');
    expect(plan.offered).toBe(true);
    expect(plan.goes.length).toBeGreaterThan(5);
    await expect(service.removeOriginals('codex', plan.id)).rejects.toThrow('out of date');
    const result = await service.removeOriginals('claude-code', plan.id);
    expect(result.trashed).toBe(plan.goes.length);
    expect(trash.mock.calls.length).toBeGreaterThanOrEqual(result.trashed);
    expect(fs.existsSync(path.join(home.root, '.claude', 'projects', FakeHome.slug(home.project('api'))))).toBe(false);
    await expect(service.removeOriginals('claude-code', plan.id)).rejects.toThrow('out of date');
    expect(fs.existsSync(path.join(home.root, '.claude', '.credentials.json'))).toBe(true);
    service.startImport(['claude-code']);
    expect(() => service.planRemoveOriginals('claude-code')).toThrow(ImportRunning);
  });

  it("puts a proposal's env values in the Keychain as the server's secrets, and marks it adopted", async () => {
    layClaudeCodeHome(home);
    await importers()['claude-code']!.run(t.context);
    expect(await service.adoptProposalSecrets('claude-code:grafana', 'lms_7')).toEqual({ stored: 1 });
    expect(secrets).toEqual({ 'lms_7/GRAFANA_TOKEN': 'glsa_FAKE_TOKEN' });
    expect((await service.proposals())[0].adoptedAs).toBe('lms_7');
    await expect(service.adoptProposalSecrets('claude-code:nope', 'lms_7')).rejects.toThrow('Not a proposal');
  });

  it('turns the Terminal switch on and off, with the shell lines, and reports the watcher\'s version', async () => {
    layClaudeCodeHome(home);
    expect(service.terminalSwitch().on).toBe(false);
    const on = await service.setTerminalSwitch(true);
    expect(on.on).toBe(true);
    expect(on.lines[0]).toBe(`export CLAUDE_CONFIG_DIR="${t.store.paths.vendorCopy('claude-code')}"`);
    expect(fs.existsSync(path.join(t.store.paths.vendorCopy('claude-code'), 'CLAUDE.md'))).toBe(true);
    expect(service.addTerminalSwitchToShell().inShell).toBe(true);
    expect(fs.readFileSync(path.join(home.root, '.zshrc'), 'utf8')).toContain('CODEX_HOME');
    expect(service.removeTerminalSwitchFromShell().inShell).toBe(false);
    expect((await service.setTerminalSwitch(false)).on).toBe(false);
    expect(service.version()).toBe(0);
  });

  it('answers a query through the search service when there is one: its conversations first, then what the words alone find, with the mode', async () => {
    layClaudeCodeHome(home);
    await importers()['claude-code']!.run(t.context);
    const all = await service.conversations({});
    const [first, second, third] = all.items;
    const search = jest.fn(async (): Promise<{ hits: { sourceId: string; vendor: string }[]; mode: 'semantic' | 'keyword' }> => ({
      hits: [{ sourceId: third.id, vendor: 'claude-code' }, { sourceId: third.id, vendor: 'claude-code' }, { sourceId: 'claude-code:gone', vendor: 'claude-code' },
        { sourceId: 'codex:other', vendor: 'codex' }, { sourceId: first.id, vendor: 'claude-code' }],
      mode: 'semantic',
    }));
    const deps = (service as unknown as { deps: ConstructorParameters<typeof AgentDataService>[0] }).deps;
    const searching = new AgentDataService({ ...deps, search: { query: search as never } });
    const page = await searching.conversations({ query: 'flaky tests', folderId: first.folderId, vendor: 'claude-code', limit: 2 });
    expect(search).toHaveBeenCalledWith('flaky tests', { kinds: ['turn'], workspaceIds: [first.folderId], limit: 100 });
    expect(page.mode).toBe('semantic');
    expect(page.items.map((c) => c.id)).toEqual([third.id, first.id]);
    expect(page.total).toBeGreaterThanOrEqual(2);
    const rest = await searching.conversations({ query: 'flaky tests', offset: 2, limit: 50 });
    expect(rest.items.map((c) => c.id)).not.toContain(third.id);
    expect(rest.items.map((c) => c.id)).not.toContain(first.id);
    expect(rest.total).toBe(page.total === 3 ? 3 : rest.total);
    expect((await searching.conversations({ folderId: second.folderId })).mode).toBeUndefined();
    search.mockRejectedValueOnce(new Error('worker gone'));
    const fallen = await searching.conversations({ query: 'flaky' });
    expect(fallen.mode).toBeUndefined();
    expect(fallen.items.length).toBeGreaterThan(0);
  });

  it('builds a handoff for a conversation, opens Build with its token, and hands the text over once', async () => {
    const { folderA } = layClaudeCodeHome(home);
    await importers()['claude-code']!.run(t.context);
    const id = (await service.conversations({ query: 'flaky' })).items[0].id;
    service.continueInBuild(id);
    expect(opened).toHaveLength(1);
    const token = decodeURIComponent(opened[0].replace('/build?handoff=', ''));
    const text = service.takeHandoff(token)!;
    expect(text.startsWith(`Continuing a Claude Code conversation from 2026-12-20 in ${fs.realpathSync(folderA)}.`)).toBe(true);
    expect(text).toContain('Fix the flaky test in retrieval');
    expect(text).toContain('Pick up from here.');
    expect(service.takeHandoff(token)).toBeNull();
    expect(() => service.continueInBuild('claude-code:nope')).toThrow('Not a conversation');
  });

  it('points the sources at a test home when one is given', () => {
    const homes = vendorHomes({ CLAUDE_CONFIG_DIR: '/elsewhere' }, '/Users/p', '/fixture');
    expect(homes.claudeCode).toBe('/fixture/.claude');
    expect(homes.claudeJson).toBe('/fixture/.claude.json');
    expect(vendorHomes({ CLAUDE_CONFIG_DIR: '/elsewhere', CODEX_HOME: 'relative' }, '/Users/p')).toMatchObject({ claudeCode: '/elsewhere', claudeJson: '/elsewhere/.claude.json', codex: '/Users/p/.codex' });
    // Claude Code's global config moves with its folder, as Claude Code reads it (UA-993); a relative value is ignored.
    expect(vendorHomes({ CLAUDE_CONFIG_DIR: 'relative' }, '/Users/p').claudeJson).toBe('/Users/p/.claude.json');
    const store = new AgentDataStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'svc-')), 'agent-data'));
    store.close();
  });
});
