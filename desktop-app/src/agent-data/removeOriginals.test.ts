import fs from 'fs';
import path from 'path';
import { createClaudeCodeImporter } from './importers/claudeCode';
import { PLAN_TTL_MS, planRemoveOriginals, removeOriginals, StalePlan } from './removeOriginals';
import { FakeHome, layClaudeCodeHome } from '../../test/agent-data/fakeHomes';
import { fakeContext } from '../../test/agent-data/fakeStore';

describe('removing the originals', () => {
  let home: FakeHome;
  let t: ReturnType<typeof fakeContext>;
  beforeEach(async () => {
    home = new FakeHome();
    t = fakeContext(home);
    layClaudeCodeHome(home);
    await createClaudeCodeImporter().run(t.context);
  });
  afterEach(() => {
    t.cleanup();
    home.remove();
  });

  it('plans only verified imported files, and leaves sign-ins, settings, caches and changed files', () => {
    const transcript = path.join(home.root, '.claude', 'projects', FakeHome.slug(home.project('website')), '11111111-1111-4111-8111-111111111111.jsonl');
    fs.appendFileSync(transcript, '{"type":"user","message":{"role":"user","content":"more"}}\n');
    const plan = planRemoveOriginals(t.store, 'claude-code');
    expect(plan.offered).toBe(true);
    const goes = plan.goes.map((g) => path.relative(home.root, g.path)).sort();
    expect(goes).toEqual([
      '.claude/CLAUDE.md',
      '.claude/history.jsonl',
      `.claude/projects/${FakeHome.slug(home.project('api'))}/33333333-3333-4333-8333-333333333333.jsonl`,
      `.claude/projects/${FakeHome.slug(home.project('website'))}/22222222-2222-4222-8222-222222222222`,
      `.claude/projects/${FakeHome.slug(home.project('website'))}/22222222-2222-4222-8222-222222222222.jsonl`,
      `.claude/projects/${FakeHome.slug(home.project('website'))}/memory/MEMORY.md`,
      `.claude/projects/${FakeHome.slug(home.project('website'))}/memory/ports.md`,
      '.claude/skills/probe',
    ]);
    expect(plan.stays).toEqual([{ path: transcript, reason: 'changed since the import' }]);
    expect(goes.some((g) => /credentials|settings|paste-cache|shell-snapshots|\.claude\.json/.test(g))).toBe(false);
    expect(plan.bytes).toBeGreaterThan(0);
  });

  it('is not offered for OpenCode or Cursor', () => {
    expect(planRemoveOriginals(t.store, 'opencode')).toMatchObject({ offered: false, goes: [] });
    expect(planRemoveOriginals(t.store, 'opencode').reason).toContain('database');
    expect(planRemoveOriginals(t.store, 'cursor').offered).toBe(false);
  });

  it('trashes what the plan said, then the folders it emptied, never the vendor root folders', async () => {
    const trashed: string[] = [];
    const trash = async (target: string) => {
      trashed.push(target);
      fs.rmSync(target, { recursive: true, force: true });
    };
    const plan = planRemoveOriginals(t.store, 'claude-code');
    const result = await removeOriginals(t.store, plan, trash);
    expect(result.trashed).toBe(plan.goes.length);
    expect(result.failed).toEqual([]);
    expect(fs.existsSync(path.join(home.root, '.claude', '.credentials.json'))).toBe(true);
    expect(fs.existsSync(path.join(home.root, '.claude', 'settings.json'))).toBe(true);
    expect(fs.existsSync(path.join(home.root, '.claude.json'))).toBe(true);
    expect(fs.existsSync(path.join(home.root, '.claude', 'projects'))).toBe(true);
    expect(fs.existsSync(path.join(home.root, '.claude', 'skills'))).toBe(true);
    expect(fs.existsSync(path.join(home.root, '.claude', 'projects', FakeHome.slug(home.project('api'))))).toBe(false);
    expect(t.store.index.listConversations().total).toBe(3);
  });

  it('refuses a stale plan, and skips a file that changed after the plan', async () => {
    const plan = planRemoveOriginals(t.store, 'claude-code');
    await expect(removeOriginals(t.store, plan, async () => undefined, new Date(Date.now() + PLAN_TTL_MS + 1))).rejects.toThrow(StalePlan);
    fs.appendFileSync(path.join(home.root, '.claude', 'CLAUDE.md'), '\nMore rules.\n');
    const trash = jest.fn(async () => undefined);
    const result = await removeOriginals(t.store, plan, trash);
    expect(result.failed).toEqual([{ path: path.join(home.root, '.claude', 'CLAUDE.md'), reason: 'changed since the plan' }]);
    expect(trash).not.toHaveBeenCalledWith(path.join(home.root, '.claude', 'CLAUDE.md'));
  });
});
