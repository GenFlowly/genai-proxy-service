import fs from 'fs';
import os from 'os';
import path from 'path';
import { ImportJob } from './importJob';
import { importers } from './importers/registry';
import { vendorHomes } from './paths';
import { AgentDataService, ExistingServer, ImportRunning } from './service';
import { AgentDataStore } from './store';
import { FakeHome, layClaudeCodeHome } from '../../test/agent-data/fakeHomes';
import { fakeContext } from '../../test/agent-data/fakeStore';

describe('the agent data service', () => {
  let home: FakeHome;
  let t: ReturnType<typeof fakeContext>;
  let existing: ExistingServer[];
  let reveal: jest.Mock;
  let trash: jest.Mock;
  let job: ImportJob;
  let service: AgentDataService;

  beforeEach(() => {
    home = new FakeHome();
    t = fakeContext(home);
    existing = [];
    reveal = jest.fn();
    trash = jest.fn(async (target: string) => fs.rmSync(target, { recursive: true, force: true }));
    job = new ImportJob({ store: t.store, homes: () => t.context.homes, spawn: () => ({ send: () => undefined, onMessage: () => undefined, onExit: () => undefined, kill: () => undefined }), log: () => undefined });
    service = new AgentDataService({ store: t.store, job, importers: importers(), homes: () => t.context.homes, reveal, trash, existingServers: async () => existing, log: () => undefined });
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
    const page = service.conversations({ folderId: website.id, limit: 1 });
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

  it('points the sources at a test home when one is given', () => {
    const homes = vendorHomes({ CLAUDE_CONFIG_DIR: '/elsewhere' }, '/Users/p', '/fixture');
    expect(homes.claudeCode).toBe('/fixture/.claude');
    expect(vendorHomes({ CLAUDE_CONFIG_DIR: '/elsewhere', CODEX_HOME: 'relative' }, '/Users/p')).toMatchObject({ claudeCode: '/elsewhere', codex: '/Users/p/.codex' });
    const store = new AgentDataStore(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'svc-')), 'agent-data'));
    store.close();
  });
});
