import fs from 'fs';
import path from 'path';

/**
 * The models each coding CLI lists, read from what the CLI keeps on this Mac: the list its own model
 * picker shows, which the CLI refreshes from its vendor. The step's Model picker shows them, so a
 * model the vendor adds appears without a release of ours (UA-561).
 */

/** A model a CLI lists: what it takes on its command line, its name for it, and its family. */
export interface CliModel {
  id: string;
  name: string;
  family?: string;
  /** Codex: the efforts it has, the ones its adapter can pass. */
  efforts?: string[];
}

/** The CLI's own name for the newest model of a family (Claude Code's "fable"), and the model it means now. */
export interface CliLatest {
  family: string;
  alias: string;
  model?: string;
}

export interface CliModels {
  models: CliModel[];
  latest?: CliLatest[];
}

/** How long a list that takes a CLI's start (OpenCode's) is kept: as long as a check is. */
export const LISTING_TTL_MS = 5 * 60_000;

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_MODELS = 200;

function readSmall(file: string): string | null {
  try {
    if (fs.statSync(file).size > MAX_FILE_BYTES) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

const record = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
const text = (value: unknown): string | undefined => (typeof value === 'string' && value.trim() ? value.trim() : undefined);

/** True when version `a` is older than `b` ("2.1.290" < "2.1.309"). */
export function olderThan(a: string, b: string): boolean {
  const left = a.split('.').map(Number);
  const right = b.split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff) return diff < 0;
  }
  return false;
}

/** Where Claude Code keeps its model catalogs, one per account: `<account>-<org>-cc.json`. */
export function claudeCodeCatalogDir(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const configDir = env.CLAUDE_CONFIG_DIR && path.isAbsolute(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : path.join(home, '.claude');
  return path.join(configDir, 'cache', 'model-catalog');
}

/**
 * Claude Code's list from one of its catalogs, as its /model picker has it: the main and overflow
 * models, not the deprecated or disabled ones nor one this Claude Code (`version`) is too old for,
 * and each family's alias with the model it means now.
 */
export function parseClaudeCodeCatalog(content: string, version?: string): CliModels | null {
  const config = record(record(record(parse(content))?.catalog)?.config);
  if (!config || !Array.isArray(config.models)) return null;
  const familyNames = new Map<string, string>();
  const models: CliModel[] = [];
  for (const entry of config.models.slice(0, MAX_MODELS)) {
    const model = record(entry);
    const id = text(model?.id);
    const name = text(model?.name);
    if (!model || !id || !name || model.disabled === true || !['main', 'overflow'].includes(String(model.section))) continue;
    const minimum = text(model.min_claude_code_version);
    if (minimum && version && olderThan(version, minimum)) continue;
    const key = text(record(model.runtime)?.family);
    const family = text(model.short_name) ?? key;
    if (key && family && !familyNames.has(key)) familyNames.set(key, family);
    models.push({ id, name, ...(family && { family }) });
  }
  if (!models.length) return null;
  const aliases = record(config.provider_alias_targets) ?? {};
  const latest = [...familyNames].flatMap(([alias, family]): CliLatest[] => {
    if (!record(aliases[alias])) return [];
    const model = text(record(aliases[alias])?.default);
    return [{ family, alias, ...(model && { model }) }];
  });
  return { models, ...(latest.length && { latest }) };
}

/** The catalog Claude Code fetched last, of the accounts it has kept one for on this Mac. */
export function readClaudeCodeModels(dir: string, version?: string): CliModels | null {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith('-cc.json'));
  } catch {
    return null;
  }
  const catalogs = names.flatMap((name) => {
    const content = readSmall(path.join(dir, name));
    const fetchedAt = content ? record(parse(content))?.fetchedAt : undefined;
    return content ? [{ content, fetchedAt: typeof fetchedAt === 'number' ? fetchedAt : 0 }] : [];
  });
  catalogs.sort((a, b) => b.fetchedAt - a.fetchedAt);
  for (const catalog of catalogs) {
    const models = parseClaudeCodeCatalog(catalog.content, version);
    if (models) return models;
  }
  return null;
}

/** Where Codex keeps its list of models. */
export function codexModelsFile(home: string, env: NodeJS.ProcessEnv = process.env): string {
  const codexHome = env.CODEX_HOME && path.isAbsolute(env.CODEX_HOME) ? env.CODEX_HOME : path.join(home, '.codex');
  return path.join(codexHome, 'models_cache.json');
}

/** "GPT-6.3-Astra" as Codex's picker words it elsewhere: "GPT-6.3 Astra". */
const codexName = (name: string) => name.replace(/-(?=[A-Za-z]+$)/, ' ');
const capitalized = (word: string) => word.charAt(0).toUpperCase() + word.slice(1);

/**
 * Codex's list from its models_cache.json, as its picker has it: the listed models in its order,
 * each in its family (the name after the version: gpt-6.2-sol is a Sol) with the efforts it has
 * that the adapter passes (`efforts`).
 */
export function parseCodexModels(content: string, efforts: readonly string[]): CliModels | null {
  const list = record(parse(content))?.models;
  if (!Array.isArray(list)) return null;
  const models = list
    .slice(0, MAX_MODELS)
    .map((entry) => record(entry))
    .filter((model): model is Record<string, unknown> => !!model && model.visibility === 'list' && !!text(model.slug))
    .sort((a, b) => (typeof a.priority === 'number' ? a.priority : Infinity) - (typeof b.priority === 'number' ? b.priority : Infinity))
    .map((model): CliModel => {
      const id = text(model.slug)!;
      const family = /^gpt-[\d.]+-([a-z]+)$/.exec(id)?.[1];
      const levels = Array.isArray(model.supported_reasoning_levels) ? model.supported_reasoning_levels : [];
      const has = levels.map((level) => text(record(level)?.effort)).filter((effort): effort is string => !!effort && efforts.includes(effort));
      return { id, name: codexName(text(model.display_name) ?? id), ...(family && { family: capitalized(family) }), ...(has.length && { efforts: has }) };
    });
  return models.length ? { models } : null;
}

export function readCodexModels(file: string, efforts: readonly string[]): CliModels | null {
  const content = readSmall(file);
  return content ? parseCodexModels(content, efforts) : null;
}

/** "opencode/deepseek-v4.1-flash-free" → "Deepseek V4.1 Flash", for a model the page has no name for. */
function openCodeName(id: string): string {
  return id
    .replace(/^opencode\//, '')
    .replace(/-free$/, '')
    .split('-')
    .map(capitalized)
    .join(' ');
}

/** OpenCode's own free models from `opencode models`: one per line, provider/model; other providers aren't used. */
export function parseOpenCodeModels(stdout: string): CliModels | null {
  const models = stdout
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => /^opencode\/[A-Za-z0-9._-]+$/.test(line))
    .slice(0, MAX_MODELS)
    .map((id): CliModel => ({ id, name: openCodeName(id) }));
  return models.length ? { models } : null;
}
