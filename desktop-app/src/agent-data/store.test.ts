import fs from 'fs';
import os from 'os';
import path from 'path';
import { AgentDataStore, StoreTooNew } from './store';
import { OTHER_FOLDER_ID } from './paths';

describe('the agent data store', () => {
  let root: string;
  let store: AgentDataStore;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'store-'));
    store = new AgentDataStore(path.join(root, 'agent-data'));
  });
  afterEach(() => {
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('makes an empty store, and refuses one from a newer app', () => {
    expect(store.read()).toEqual({ version: 1, imports: [], sources: {} });
    fs.writeFileSync(path.join(root, 'agent-data', 'store.json'), JSON.stringify({ version: 99 }));
    expect(() => new AgentDataStore(path.join(root, 'agent-data'))).toThrow(StoreTooNew);
  });

  it('gives a folder one record however it is reached, and the unknown folder its own', () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'real-'));
    const link = path.join(root, 'link');
    fs.symlinkSync(real, link);
    const a = store.workspace(real, 'website');
    const b = store.workspace(link, 'site-again');
    expect(a.id).toBe(b.id);
    expect(store.workspaceNames(a)).toEqual(['website', 'site-again']);
    expect(store.workspace(null).id).toBe(OTHER_FOLDER_ID);
    expect(store.workspace('/no/such/folder/anywhere').id).not.toBe(store.workspace('/no/such/other').id);
    expect(fs.existsSync(path.join(a.dir, 'memory', 'learned'))).toBe(true);
    expect(store.workspaces().map((w) => w.id).sort()).toEqual([a.id, OTHER_FOLDER_ID, store.workspace('/no/such/folder/anywhere').id, store.workspace('/no/such/other').id].sort());
    fs.rmSync(real, { recursive: true, force: true });
  });

  it('writes notes with where they came from, keeping their own frontmatter, and lists them index first', () => {
    const record = store.workspace(root);
    const dir = store.notesDir(record, 'memory');
    const ports = store.writeNote(dir, '---\nname: dev-ports\ndescription: Ports\nmetadata:\n  type: project\n---\n\nText.\n', { vendor: 'claude-code', path: '/p/ports.md' }, { fileName: 'ports.md', importedAt: '2026-12-21T00:00:00.000Z' });
    store.writeNote(dir, '# Memory Index\n', { vendor: 'claude-code', path: '/p/MEMORY.md' }, { fileName: 'MEMORY.md', name: 'MEMORY', importedAt: '2026-12-21T00:00:00.000Z' });
    expect(fs.readFileSync(ports, 'utf8')).toBe('---\nname: dev-ports\ndescription: Ports\nmetadata:\n  type: project\nsource: claude-code /p/ports.md\nimportedAt: 2026-12-21T00:00:00.000Z\n---\nText.\n');
    const listed = store.listNotes(dir);
    expect(listed.map((n) => n.name)).toEqual(['MEMORY', 'dev-ports']);
    expect(listed[1]).toMatchObject({ description: 'Ports', source: 'claude-code /p/ports.md' });
    expect(store.deleteNote(ports)).toBe(true);
    expect(store.deleteNote('/etc/passwd')).toBe(false);
    expect(store.listNotes(dir).map((n) => n.name)).toEqual(['MEMORY']);
  });

  it('copies a skill tree, following only links that stay inside it', () => {
    const source = path.join(root, 'skill');
    fs.mkdirSync(path.join(source, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), 'skill');
    fs.writeFileSync(path.join(source, 'sub', 'a.txt'), 'a');
    fs.symlinkSync('/etc/hosts', path.join(source, 'outside'));
    const target = path.join(store.global.dir, 'skills', 'probe');
    expect(store.copyTree(source, target)).toBe(2);
    expect(fs.existsSync(path.join(target, 'outside'))).toBe(false);
    expect(store.listSkills(path.join(store.global.dir, 'skills'))).toEqual(['probe']);
  });

  it('keeps proposals per vendor, marks one as adopted, and removes a vendor cleanly', () => {
    store.writeProposals('claude-code', [{ id: 'claude-code:grafana', vendor: 'claude-code', name: 'grafana', sourcePath: '/p/.claude.json', command: 'npx', args: [], env: { TOKEN: 'secret' } }]);
    store.writeProposals('codex', [{ id: 'codex:docs', vendor: 'codex', name: 'docs', sourcePath: '/p/.codex/config.toml', url: 'https://x' }]);
    store.adoptProposal('claude-code:grafana', 'lms_1');
    expect(store.proposals('claude-code')[0].adoptedAs).toBe('lms_1');
    const record = store.workspace(root);
    store.writeNote(store.notesDir(record, 'memory'), 'a', { vendor: 'claude-code', path: '/p/a.md' }, { fileName: 'a.md' });
    store.writeNote(store.notesDir(record, 'memory'), 'b', { vendor: 'codex', path: '/p/b.md' }, { fileName: 'b.md' });
    store.writeNote(store.notesDir(record, 'learned'), 'learned', { vendor: 'unbiase', path: 'run job_1' }, { fileName: 'l.md' });
    const raw = store.rawPath(record, 'claude-code', 'x.jsonl');
    fs.mkdirSync(path.dirname(raw), { recursive: true });
    fs.writeFileSync(raw, '{}\n');
    store.index.upsertConversation({ conversation: { id: 'claude-code:x', vendor: 'claude-code', vendorId: 'x', folderId: record.id, title: 't', startedAt: null, endedAt: null, model: null, rawPath: raw }, turns: [], events: [] });
    store.index.recordFile({ vendor: 'claude-code', sourcePath: '/p/x.jsonl', size: 1, mtimeMs: 1, sha256: null, copiedTo: raw, conversationId: 'claude-code:x', kind: 'conversations' });
    store.recordImport({ vendor: 'claude-code', startedAt: 'a', finishedAt: 'b', counts: { conversations: 1, notes: 1, instructions: 0, skills: 0, mcpServers: 1 }, skipped: 0, errors: [], cancelled: false });

    expect(store.removeImported('claude-code')).toEqual({ files: 2, conversations: 1 });
    expect(fs.existsSync(raw)).toBe(false);
    expect(store.listNotes(store.notesDir(record, 'memory')).map((n) => n.name)).toEqual(['b']);
    expect(store.listNotes(store.notesDir(record, 'learned'))).toHaveLength(1);
    expect(store.proposals().map((p) => p.id)).toEqual(['codex:docs']);
    expect(store.read().sources).toEqual({});
    expect(store.index.listConversations().total).toBe(0);
  });

  it('tells listeners about changes and summarizes a record', () => {
    const seen = jest.fn();
    store.onChange(seen);
    const record = store.workspace(root, 'demo');
    store.writeNote(store.notesDir(record, 'memory'), 'n', { vendor: 'codex', path: '/p/n.md' });
    store.recordImport({ vendor: 'codex', startedAt: 'a', finishedAt: 'b', counts: { conversations: 0, notes: 1, instructions: 0, skills: 0, mcpServers: 0 }, skipped: 0, errors: [], cancelled: false });
    expect(seen).toHaveBeenCalled();
    expect(store.summarize(record)).toEqual({ id: record.id, path: fs.realpathSync(root), names: ['demo'], counts: { conversations: 0, notes: 1, instructions: 0, skills: 0, mcpServers: 0 }, learnedNotes: 0 });
    expect(store.read().sources.codex?.lastImportAt).toBe('b');
  });

  it('keeps the recall switch per folder with a global default, on until turned off (UA-477)', () => {
    const seen = jest.fn();
    store.onChange(seen);
    expect(store.recallOn(root)).toBe(true);
    expect(store.recallSetting(null)).toEqual({ on: true, default: true, override: null });
    expect(store.recallSetting(root)).toEqual({ on: true, default: true, override: null });
    expect(store.setRecallSetting(null, false)).toEqual({ on: false, default: false, override: null });
    expect(store.recallOn(root)).toBe(false);
    expect(store.read().recall).toBe(false);
    expect(store.setRecallSetting(root, true)).toEqual({ on: true, default: false, override: true });
    expect(store.recallOn(root)).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(store.workspace(root).dir, 'folder.json'), 'utf8')).recall).toBe(true);
    store.workspace(root, 'a-new-name');
    expect(store.recallSetting(root).override).toBe(true);
    expect(store.setRecallSetting(root, null)).toEqual({ on: false, default: false, override: null });
    expect(JSON.parse(fs.readFileSync(path.join(store.workspace(root).dir, 'folder.json'), 'utf8')).recall).toBeUndefined();
    expect(store.setRecallSetting(null, null)).toEqual({ on: true, default: true, override: null });
    expect(store.read().recall).toBeUndefined();
    expect(seen).toHaveBeenCalled();
  });

  it('keeps the review switch, off until turned on (UA-404)', () => {
    expect(store.reviewRuns()).toBe(false);
    expect(store.setReviewRuns(true)).toBe(true);
    expect(store.reviewRuns()).toBe(true);
    expect(store.read().reviewRuns).toBe(true);
    store.setReviewRuns(false);
    expect(store.reviewRuns()).toBe(false);
  });
});
