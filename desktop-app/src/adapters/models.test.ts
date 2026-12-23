import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  claudeCodeCatalogDir, codexModelsFile, olderThan, parseClaudeCodeCatalog, parseCodexModels, parseOpenCodeModels, readClaudeCodeModels,
  readCodexModels,
} from './models';
import { EFFORTS } from './codex';

/** A Claude Code model catalog the way it keeps one, cut down to what is read. */
function catalog(models: object[], aliases: object = {}, fetchedAt = 1) {
  return JSON.stringify({ version: 2, fetchedAt, catalog: { surface: 'cc', config: { id: 'cc', models, provider_alias_targets: aliases } } });
}
const claude = (id: string, name: string, family: string, more: object = {}) => ({
  id, name, short_name: family.charAt(0).toUpperCase() + family.slice(1), section: 'main', runtime: { family }, ...more,
});

describe("Claude Code's model catalog", () => {
  const CATALOG = catalog(
    [
      claude('claude-opus-5-6', 'Opus 5.6', 'opus'),
      claude('claude-fable-5-2', 'Fable 5.2', 'fable', { min_claude_code_version: '2.1.290' }),
      claude('claude-fable-5-3', 'Fable 5.3', 'fable', { min_claude_code_version: '2.1.400' }),
      claude('claude-fable-5-1', 'Fable 5.1', 'fable', { section: 'overflow' }),
      claude('claude-sonnet-4-6', 'Sonnet 4.6', 'sonnet', { section: 'deprecated' }),
      claude('claude-sonnet-5-5', 'Sonnet 5.5', 'sonnet', { disabled: true }),
      claude('claude-haiku-5-5', 'Haiku 5.5', 'haiku'),
    ],
    { opus: { default: 'claude-opus-5-6', per_provider: { bedrock: 'claude-opus-5-5' } }, fable: { default: 'claude-fable-5-2' }, sonnet: { default: 'claude-sonnet-5-6' } },
  );

  it("lists the main and overflow models in its order, each in its family, and each family's alias with the model it means now", () => {
    expect(parseClaudeCodeCatalog(CATALOG, '2.1.309')).toEqual({
      models: [
        { id: 'claude-opus-5-6', name: 'Opus 5.6', family: 'Opus' },
        { id: 'claude-fable-5-2', name: 'Fable 5.2', family: 'Fable' },
        { id: 'claude-fable-5-1', name: 'Fable 5.1', family: 'Fable' },
        { id: 'claude-haiku-5-5', name: 'Haiku 5.5', family: 'Haiku' },
      ],
      latest: [
        { family: 'Opus', alias: 'opus', model: 'claude-opus-5-6' },
        { family: 'Fable', alias: 'fable', model: 'claude-fable-5-2' },
      ],
    });
  });

  it('keeps a model this Claude Code is too old for out, and keeps every model when the version is unknown', () => {
    const ids = (version?: string) => parseClaudeCodeCatalog(CATALOG, version)!.models.map((m) => m.id);
    expect(ids('2.1.280')).not.toContain('claude-fable-5-2');
    expect(ids('2.1.400')).toContain('claude-fable-5-3');
    expect(ids()).toContain('claude-fable-5-3');
  });

  it('reads nothing from a file that is not a catalog', () => {
    expect(parseClaudeCodeCatalog('not json')).toBeNull();
    expect(parseClaudeCodeCatalog(JSON.stringify({ catalog: {} }))).toBeNull();
    expect(parseClaudeCodeCatalog(catalog([{ id: 7 }, { name: 'No id' }]))).toBeNull();
  });

  describe('on this Mac', () => {
    let dir: string;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-catalog-')); });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('reads the catalog Claude Code fetched last, and nothing when there is none', () => {
      expect(readClaudeCodeModels(path.join(dir, 'missing'))).toBeNull();
      fs.writeFileSync(path.join(dir, 'a-b-cc.json'), catalog([claude('claude-old-1', 'Old 1', 'old')], {}, 10));
      fs.writeFileSync(path.join(dir, 'c-d-cc.json'), catalog([claude('claude-new-2', 'New 2', 'new')], {}, 20));
      fs.writeFileSync(path.join(dir, 'published-x.json'), catalog([claude('claude-pub-1', 'Pub 1', 'pub')], {}, 30));
      expect(readClaudeCodeModels(dir)!.models.map((m) => m.id)).toEqual(['claude-new-2']);
    });

    it('is under CLAUDE_CONFIG_DIR when it is set', () => {
      expect(claudeCodeCatalogDir('/Users/someone', {})).toBe('/Users/someone/.claude/cache/model-catalog');
      expect(claudeCodeCatalogDir('/Users/someone', { CLAUDE_CONFIG_DIR: '/Users/someone/cc' })).toBe('/Users/someone/cc/cache/model-catalog');
      expect(claudeCodeCatalogDir('/Users/someone', { CLAUDE_CONFIG_DIR: 'relative' })).toBe('/Users/someone/.claude/cache/model-catalog');
    });
  });
});

describe("Codex's models_cache.json", () => {
  const level = (effort: string) => ({ effort, description: effort });
  const CACHE = JSON.stringify({
    fetched_at: '2026-12-23T10:42:40Z',
    models: [
      { slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol', visibility: 'list', priority: 3, supported_reasoning_levels: ['low', 'high', 'ultra'].map(level) },
      { slug: 'gpt-6.3-astra', display_name: 'GPT-6.3-Astra', visibility: 'list', priority: 1, supported_reasoning_levels: ['low', 'max', 'persistent'].map(level) },
      { slug: 'gpt-6.1-terra', display_name: 'GPT-6.1 Terra', visibility: 'list', priority: 4 },
      { slug: 'gpt-5.5', display_name: 'GPT-5.5', visibility: 'list', priority: 12, supported_reasoning_levels: ['low'].map(level) },
      { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide', priority: 13 },
    ],
  });

  it("lists the listed models in Codex's order, each in its family, with the efforts the adapter passes", () => {
    expect(parseCodexModels(CACHE, EFFORTS)).toEqual({
      models: [
        { id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', family: 'Astra', efforts: ['low', 'max'] },
        { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', family: 'Sol', efforts: ['low', 'high', 'ultra'] },
        { id: 'gpt-6.1-terra', name: 'GPT-6.1 Terra', family: 'Terra' },
        { id: 'gpt-5.5', name: 'GPT-5.5', efforts: ['low'] },
      ],
    });
  });

  it('reads nothing from a file that is not the list', () => {
    expect(parseCodexModels('{', EFFORTS)).toBeNull();
    expect(parseCodexModels(JSON.stringify({ models: [{ slug: 'x', visibility: 'hide' }] }), EFFORTS)).toBeNull();
  });

  it('is under CODEX_HOME when it is set, and missing reads as nothing', () => {
    expect(codexModelsFile('/Users/someone', {})).toBe('/Users/someone/.codex/models_cache.json');
    expect(codexModelsFile('/Users/someone', { CODEX_HOME: '/Users/someone/cx' })).toBe('/Users/someone/cx/models_cache.json');
    expect(readCodexModels(path.join(os.tmpdir(), 'no-such-codex', 'models_cache.json'), EFFORTS)).toBeNull();
  });
});

describe('`opencode models`', () => {
  it("lists OpenCode's own models, not other providers', each with a name", () => {
    expect(parseOpenCodeModels('opencode/big-pickle\nanthropic/claude-x\nopencode/deepseek-v4.1-flash-free\n\nnot a model line\n')).toEqual({
      models: [
        { id: 'opencode/big-pickle', name: 'Big Pickle' },
        { id: 'opencode/deepseek-v4.1-flash-free', name: 'Deepseek V4.1 Flash' },
      ],
    });
    expect(parseOpenCodeModels('')).toBeNull();
  });
});

describe('versions', () => {
  it('compares them part by part', () => {
    expect(olderThan('2.1.309', '2.1.354')).toBe(true);
    expect(olderThan('2.1.309', '2.1.290')).toBe(false);
    expect(olderThan('2.1.309', '2.1.309')).toBe(false);
    expect(olderThan('2.1', '2.1.1')).toBe(true);
  });
});
