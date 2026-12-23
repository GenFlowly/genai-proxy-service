import { FACADE_CODES } from './types';

/**
 * The rules a Code agent made on this Mac must pass (UA-491, design rules 17 and 20): the
 * proxy's GraphValidationService and GraphDataFlow rules for an agent whose steps are Coding
 * agent steps, with the same codes and English, so the apps translate a local refusal like a
 * server one. Any other kind of step needs the account: it is refused with LOGIN_REQUIRED.
 */

/** A step of an agent as the editor holds it (the proxy's EditorGraphNode). */
export interface EditorGraphNode {
  nodeId: string;
  nodeType: string;
  name: string;
  config: string;
}

/** An agent as the editor holds it, saved or not (the proxy's EditorGraph); what a version keeps. */
export interface EditorGraph {
  name: string;
  category?: string | null;
  maxIterations: number;
  inputName?: string | null;
  entryPoint: string;
  edges: string;
  nodes: EditorGraphNode[];
  layout?: string | null;
}

/** One problem with an agent (the proxy's ValidationIssue). */
export interface ValidationIssue {
  stepId: string | null;
  field: string | null;
  message: string;
  line: number | null;
  code: string | null;
  params: Record<string, string> | null;
}

/** A value a step can read (the proxy's ReadableKey). */
export interface ReadableKey {
  key: string;
  label: string;
  sourceStepId: string | null;
  sourceType: string;
  fields: string[];
}

/** The proxy's AgentValidationResponse. */
export interface RuleCheck {
  valid: boolean;
  issues: ValidationIssue[];
  readableKeys: Record<string, ReadableKey[]>;
  warnings: ValidationIssue[];
}

export const CODING_NODE_TYPE = 'CODING_AGENT';
export const END_NODE = '__end__';
export const ANSWER_KEY = 'generated_response';
export const CODING_AGENTS = ['claude-code', 'codex', 'opencode'];
export const CODING_LEVELS = ['read', 'edit', 'edit_and_run'];
export const CODING_TIME_LIMIT = { min: 1, max: 60 };
export const MAX_ITERATIONS = { min: 1, max: 100 };

/** The proxy's config/graph-node-types.json: each type and what it runs as. */
export const NODE_KINDS: Record<string, string> = {
  GENERATION: 'llm',
  QUERY_ANALYZER: 'llm',
  QUERY_REWRITER: 'llm',
  RESULT_RANKER: 'llm',
  RESPONSE_GENERATOR: 'llm',
  MEMORY: 'memory',
  TOOL_EXECUTOR: 'tools',
  HUMAN_INPUT: 'human_input',
  APPROVAL: 'approval',
  PARALLEL: 'parallel',
  FOR_EACH: 'for_each',
  LOOP: 'loop',
  ROUTE: 'route',
  CODING_AGENT: 'coding',
};

export const DEFAULT_OUTPUT_KEYS: Record<string, string> = { GENERATION: ANSWER_KEY, CODING_AGENT: 'coding_result' };

const FLOW_TYPES = new Set(['PARALLEL', 'FOR_EACH', 'LOOP']);
const CONDITION_TYPES = ['bool', 'list_empty', 'value', 'tool_route', 'rules', 'approval'];

/** The run's own values a template may read (GraphDataFlow.builtins), the labelled ones first. */
export const BUILTIN_LABELS: Record<string, string> = { original_query: 'Prompt', current_date: "Today's date" };
const BUILTINS = new Set([
  ...Object.keys(BUILTIN_LABELS),
  'query', 'context', 'chunks_text', 'web_context', 'rewritten_query', 'customer_id', 'client',
  'data_type', 'request_source', 'query_intent', 'needs_rewrite', 'llm_provider', 'llm_model',
  'request_system_prompt', 'memories_block', 'web_search_answer', 'turn_id', 'agent_depth', 'error',
  'loop_pass', 'item_index',
]);
const WRITTEN_LABELS: Record<string, string> = {
  memories: 'Memories', human_response: "Person's reply", loop_capped: 'Loop hit its cap', coding_result: "Coding agent's answer",
  approved: 'Approved text', approval: 'Approval',
};

/** The proxy's message enums, for the codes a local check can raise, with their English. */
export const RULE_MESSAGES: Record<string, string> = {
  AGENT_NAME_BLANK: 'name must not be blank',
  AGENT_NODES_EMPTY: 'A graph needs at least one node.',
  AGENT_MAX_ITERATIONS_OUT_OF_RANGE: 'maxIterations must be between 1 and 100 (got {maxIterations}).',
  AGENT_NODE_CONFIG_INVALID_JSON: "Node '{nodeId}' has an invalid config (not valid JSON)",
  AGENT_NODE_NAME_MISSING: "Node '{tempId}' is missing a name.",
  AGENT_NODE_TYPE_UNKNOWN: "Node '{node}' has unknown node type '{nodeType}'. Allowed types: {allowed}.",
  AGENT_TEMP_ID_DUPLICATE: "Duplicate tempId '{tempId}'.",
  AGENT_ENTRY_POINT_UNKNOWN: "entryPoint '{entryPoint}' is not in the graph's nodeIds.",
  AGENT_EDGES_INVALID_JSON: 'edges is not valid JSON',
  AGENT_EDGE_FROM_MISSING: "Edge is missing 'from' field.",
  AGENT_EDGE_TO_MISSING: "Edge is missing 'to' field.",
  AGENT_EDGE_SOURCE_UNKNOWN: "Edge 'from' references unknown nodeId '{from}'.",
  AGENT_EDGE_TARGET_UNKNOWN: "Edge 'to' references unknown nodeId '{to}' (use '__end__' to terminate).",
  AGENT_CONDITIONAL_EDGE_FROM_MISSING: "Conditional edge is missing 'from' field.",
  AGENT_CONDITIONAL_EDGE_SOURCE_UNKNOWN: "Conditional edge 'from' references unknown nodeId '{from}'.",
  AGENT_CONDITIONAL_EDGE_ROUTES_MISSING: "Conditional edge from '{from}' is missing 'routes' map.",
  AGENT_CONDITIONAL_EDGE_TARGET_UNKNOWN: "Conditional edge route target '{target}' is unknown (use a nodeId or '__end__').",
  AGENT_CONDITIONAL_EDGE_TYPE_INVALID: 'Step “{name}” has an unknown route type “{conditionType}”; use one of {allowed}.',
  AGENT_GRAPH_HAS_CYCLE: "This graph contains a cycle. Loops are only supported through a TOOL_EXECUTOR node's tool_route edges, which terminate when the model stops calling tools.",
  AGENT_NODES_UNREACHABLE: "The following nodes are unreachable from entryPoint '{entryPoint}': {nodeIds}. Connect them to the graph or remove them via the graph-node API.",
  AGENT_FLOW_SETTING_OUT_OF_RANGE: "Node '{nodeId}': {setting} must be a whole number from {min} to {max}.",
  AGENT_STEP_READS_ITEM_OUTSIDE_FOR_EACH: "Step '{stepId}' reads {placeholder}, but {item…} is only for steps inside a For each step.",
  AGENT_STEP_READS_BEFORE_WRITTEN: "Step '{stepId}' reads '{key}' before every path to it has written it.",
  AGENT_STEP_READS_UNWRITTEN: "Step '{stepId}' reads '{key}', which no step writes.",
  AGENT_CATEGORY_CODE_NEEDS_CODING_STEP: 'Only an agent with a Coding agent step can be in the Code category.',
  CODING_AGENT_IN_FLOW_STEP: "Node '{nodeId}': '{stepId}' runs a coding agent; only steps outside a For each, Parallel or Loop step can.",
  CODING_AGENT_UNKNOWN_AGENT: "Node '{nodeId}': agent is claude-code, codex or opencode, not '{agent}'.",
  CODING_AGENT_NO_WORKSPACE: "Node '{nodeId}': a Coding agent step names its workspace.",
  CODING_AGENT_MAX_LEVEL_INVALID: "Node '{nodeId}': max_level is read, edit or edit_and_run, not '{level}'.",
  [FACADE_CODES.LOGIN_REQUIRED]: 'Sign in to use {feature}.',
};

export function fillMessage(english: string, params: Record<string, string>): string {
  return english.replace(/\{(\w+)\}/g, (hole, name: string) => params[name] ?? hole);
}

/** An issue with a message of the proxy's, its params filled in; params of other types read as text. */
export function issueOf(
  code: string,
  params: Record<string, string | number> = {},
  where: { stepId?: string | null; field?: string | null; line?: number | null } = {},
): ValidationIssue {
  const text = Object.fromEntries(Object.entries(params).map(([k, v]) => [k, String(v)]));
  return {
    stepId: where.stepId ?? null,
    field: where.field ?? null,
    message: fillMessage(RULE_MESSAGES[code] ?? code, text),
    line: where.line ?? null,
    code,
    params: Object.keys(text).length ? text : null,
  };
}

/** Whether the issue is the refusal of a step kind that needs the account. */
export const needsAccount = (issue: ValidationIssue): boolean => issue.code === FACADE_CODES.LOGIN_REQUIRED;

export const kindOf = (nodeType: string): string | null => NODE_KINDS[nodeType] ?? null;
export const isCodingType = (nodeType: string): boolean => kindOf(nodeType) === 'coding';

type Config = Record<string, unknown>;

/** A config as an object, or null when it isn't valid JSON (an object). */
export function parseConfig(text: string | undefined | null): Config | null {
  if (text === undefined || text === null || text.trim() === '') return {};
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Config) : null;
  } catch {
    return null;
  }
}

interface Edge { from?: string; to?: string }
interface ConditionalEdge { from?: string; condition_key?: string; condition_type?: string; routes?: Record<string, string> }
interface Edges { plain: Edge[]; conditional: ConditionalEdge[] }

function parseEdges(text: string): Edges | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((e) => e && typeof e === 'object') : []);
  if ((o.edges !== undefined && !Array.isArray(o.edges)) || (o.conditional_edges !== undefined && !Array.isArray(o.conditional_edges))) return null;
  return { plain: list(o.edges) as Edge[], conditional: list(o.conditional_edges) as ConditionalEdge[] };
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** The key a step writes: its output_key, else its type's default; null when it writes fields instead. */
export function outputKeyOf(nodeType: string, config: Config): string | null {
  if (Array.isArray(config.output) && config.output.some((f) => f && typeof f === 'object')) return null;
  const key = str(config.output_key)?.trim();
  return key || DEFAULT_OUTPUT_KEYS[nodeType] || null;
}

const humanize = (key: string) => key.replace(/[_-]+/g, ' ').trim().replace(/^./, (c) => c.toUpperCase());

/**
 * Every issue with the agent, what each step can read, and what is worth a look. The rules of
 * the proxy's validator that a coding-only agent meets: its name and rounds, its steps' names,
 * types and configs, its edges (known ends, no cycles but a tool loop, every step reachable),
 * the Coding agent step's settings (rule 23) and where it may sit (main path only), and what
 * each step's prompt reads (rule 20). A step of any other kind is one LOGIN_REQUIRED issue.
 */
export function checkAgent(graph: EditorGraph): RuleCheck {
  const issues: ValidationIssue[] = [];
  const warnings: ValidationIssue[] = [];
  const add = (code: string, params: Record<string, string | number> = {}, where: { stepId?: string | null; field?: string | null } = {}) =>
    issues.push(issueOf(code, params, where));

  if (!graph.name || !graph.name.trim()) add('AGENT_NAME_BLANK', {}, { field: 'name' });
  if (!Number.isInteger(graph.maxIterations) || graph.maxIterations < MAX_ITERATIONS.min || graph.maxIterations > MAX_ITERATIONS.max) {
    add('AGENT_MAX_ITERATIONS_OUT_OF_RANGE', { maxIterations: String(graph.maxIterations) }, { field: 'maxIterations' });
  }
  if (graph.nodes.length === 0) add('AGENT_NODES_EMPTY');

  const ids: string[] = [];
  const types = new Map<string, string>();
  const configs = new Map<string, Config>();
  const names = new Map<string, string>();
  const seen = new Set<string>();
  for (const node of graph.nodes) {
    if (seen.has(node.nodeId)) {
      add('AGENT_TEMP_ID_DUPLICATE', { tempId: node.nodeId }, { stepId: node.nodeId });
      continue;
    }
    seen.add(node.nodeId);
    ids.push(node.nodeId);
    types.set(node.nodeId, node.nodeType);
    names.set(node.nodeId, node.name);
    if (!node.name || !node.name.trim()) add('AGENT_NODE_NAME_MISSING', { tempId: node.nodeId }, { stepId: node.nodeId, field: 'name' });
    const kind = kindOf(node.nodeType);
    if (kind === null) {
      add('AGENT_NODE_TYPE_UNKNOWN', { node: node.nodeId, nodeType: node.nodeType, allowed: Object.keys(NODE_KINDS).join(', ') }, { stepId: node.nodeId, field: 'nodeType' });
    } else if (kind !== 'coding') {
      add(FACADE_CODES.LOGIN_REQUIRED, { feature: 'steps' }, { stepId: node.nodeId, field: 'nodeType' });
    }
    const config = parseConfig(node.config);
    if (config === null) add('AGENT_NODE_CONFIG_INVALID_JSON', { nodeId: node.nodeId }, { stepId: node.nodeId, field: 'config' });
    configs.set(node.nodeId, config ?? {});
  }
  const idSet = new Set(ids);
  const nameOf = (id: string) => names.get(id)?.trim() || id;

  const edges = parseEdges(graph.edges);
  if (!edges) {
    add('AGENT_EDGES_INVALID_JSON', {}, { field: 'edges' });
    return { valid: false, issues, readableKeys: {}, warnings };
  }
  const structural = issues.length;
  if (!idSet.has(graph.entryPoint)) add('AGENT_ENTRY_POINT_UNKNOWN', { entryPoint: graph.entryPoint }, { field: 'entryPoint' });
  for (const edge of edges.plain) {
    if (edge.from === undefined) { add('AGENT_EDGE_FROM_MISSING', {}, { field: 'edges' }); continue; }
    if (edge.to === undefined) { add('AGENT_EDGE_TO_MISSING', {}, { field: 'edges' }); continue; }
    if (!idSet.has(edge.from)) add('AGENT_EDGE_SOURCE_UNKNOWN', { from: edge.from }, { field: 'edges' });
    if (edge.to !== END_NODE && !idSet.has(edge.to)) add('AGENT_EDGE_TARGET_UNKNOWN', { to: edge.to }, { field: 'edges' });
  }
  for (const edge of edges.conditional) {
    if (edge.from === undefined) { add('AGENT_CONDITIONAL_EDGE_FROM_MISSING', {}, { field: 'edges' }); continue; }
    if (!idSet.has(edge.from)) { add('AGENT_CONDITIONAL_EDGE_SOURCE_UNKNOWN', { from: edge.from }, { field: 'edges' }); continue; }
    if (!edge.routes || typeof edge.routes !== 'object') { add('AGENT_CONDITIONAL_EDGE_ROUTES_MISSING', { from: edge.from }, { stepId: edge.from, field: 'edges' }); continue; }
    if (edge.condition_type && !CONDITION_TYPES.includes(edge.condition_type)) {
      add('AGENT_CONDITIONAL_EDGE_TYPE_INVALID', { name: nameOf(edge.from), conditionType: edge.condition_type, allowed: CONDITION_TYPES.join(', ') }, { stepId: edge.from, field: 'edges' });
    }
    for (const target of Object.values(edge.routes)) {
      if (target !== END_NODE && !idSet.has(target)) add('AGENT_CONDITIONAL_EDGE_TARGET_UNKNOWN', { target }, { stepId: edge.from, field: 'edges' });
    }
  }

  const next = new Map<string, string[]>();
  const link = (from: string, to: string) => {
    if (!next.has(from)) next.set(from, []);
    if (to !== END_NODE) next.get(from)!.push(to);
  };
  for (const e of edges.plain) if (e.from && e.to) link(e.from, e.to);
  for (const c of edges.conditional) {
    if (!c.from || !c.routes || c.condition_type === 'tool_route') continue;
    for (const target of Object.values(c.routes)) link(c.from, target);
  }
  if (hasCycle(ids, next)) add('AGENT_GRAPH_HAS_CYCLE', {}, { field: 'edges' });

  const toolLoops = new Map<string, string[]>();
  for (const c of edges.conditional) {
    if (c.from && c.routes && c.condition_type === 'tool_route') toolLoops.set(c.from, Object.values(c.routes));
  }
  const implied = new Map<string, string[]>();
  for (const id of ids) {
    if (!FLOW_TYPES.has(types.get(id)!)) continue;
    const config = configs.get(id)!;
    const inner = [...strings(config.steps), ...(Array.isArray(config.branches) ? config.branches.flatMap(strings) : [])];
    implied.set(id, inner);
    inner.forEach((step) => {
      if (!idSet.has(step) || !isCodingType(types.get(step)!)) return;
      const branch = Array.isArray(config.branches) ? (config.branches as unknown[]).findIndex((b) => strings(b).includes(step)) : -1;
      const params: Record<string, string | number> = { nodeId: id, stepId: step };
      if (branch >= 0) params.branch = branch + 1;
      add('CODING_AGENT_IN_FLOW_STEP', params, { stepId: id, field: 'config' });
    });
  }
  if (idSet.has(graph.entryPoint)) {
    const reached = new Set<string>();
    const queue = [graph.entryPoint];
    while (queue.length) {
      const id = queue.shift()!;
      if (reached.has(id)) continue;
      reached.add(id);
      for (const to of [...(next.get(id) ?? []), ...(toolLoops.get(id) ?? []).filter((t) => t !== END_NODE), ...(implied.get(id) ?? [])]) queue.push(to);
    }
    const unreachable = ids.filter((id) => !reached.has(id));
    if (unreachable.length) add('AGENT_NODES_UNREACHABLE', { entryPoint: graph.entryPoint, nodeIds: unreachable.join(', ') }, { field: 'edges' });
  }

  for (const id of ids) {
    if (!isCodingType(types.get(id)!)) continue;
    const config = configs.get(id)!;
    const agent = str(config.agent);
    if (!agent || !CODING_AGENTS.includes(agent)) add('CODING_AGENT_UNKNOWN_AGENT', { nodeId: id, agent: agent ?? '' }, { stepId: id, field: 'agent' });
    if (!str(config.workspace)?.trim()) add('CODING_AGENT_NO_WORKSPACE', { nodeId: id }, { stepId: id, field: 'workspace' });
    if (config.max_level !== undefined && config.max_level !== null) {
      const level = str(config.max_level);
      if (!level || !CODING_LEVELS.includes(level)) add('CODING_AGENT_MAX_LEVEL_INVALID', { nodeId: id, level: level ?? JSON.stringify(config.max_level) }, { stepId: id, field: 'max_level' });
    }
    if (config.time_limit_minutes !== undefined && config.time_limit_minutes !== null) {
      const minutes = config.time_limit_minutes;
      if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < CODING_TIME_LIMIT.min || minutes > CODING_TIME_LIMIT.max) {
        add('AGENT_FLOW_SETTING_OUT_OF_RANGE', { nodeId: id, setting: 'time_limit_minutes', min: CODING_TIME_LIMIT.min, max: CODING_TIME_LIMIT.max }, { stepId: id, field: 'time_limit_minutes' });
      }
    }
  }

  const structureBroken = issues.slice(structural).some((i) => i.field === 'edges' || i.field === 'entryPoint') || issues.some((i) => i.field === 'nodeType' && !needsAccount(i));
  if (structureBroken) return { valid: false, issues, readableKeys: {}, warnings };

  const flow = analyzeReads(ids, types, configs, graph.entryPoint, edges, implied);
  issues.push(...flow.issues);
  return { valid: issues.length === 0, issues, readableKeys: flow.readableKeys, warnings };
}

function hasCycle(ids: string[], next: Map<string, string[]>): boolean {
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => {
    const s = state.get(id);
    if (s === 1) return true;
    if (s === 2) return false;
    state.set(id, 1);
    for (const to of next.get(id) ?? []) if (visit(to)) return true;
    state.set(id, 2);
    return false;
  };
  return ids.some(visit);
}

interface Written { key: string; label: string; sourceStepId: string | null; sourceType: string }

const PLACEHOLDER = /\{(\w+(?:\.\w+)*)\}/g;
const SECTION = /\{\?(\w+)\}([\s\S]*?)\{\/\1\}/g;
const REQUEST_VARIABLE = /\{\{\s*\w+\s*\}\}/g;

/**
 * Rule 20 for the steps on the main path: a step's input template reads only the run's own
 * values and keys written before it on every path; inside `{?key}…{/key}` a key only needs some
 * step to write it; `{item…}` is for steps inside a For each step. And what each step can read.
 */
function analyzeReads(
  ids: string[], types: Map<string, string>, configs: Map<string, Config>, entryPoint: string, edges: Edges, implied: Map<string, string[]>,
): { issues: ValidationIssue[]; readableKeys: Record<string, ReadableKey[]> } {
  const issues: ValidationIssue[] = [];
  const inner = new Set([...implied.values()].flat());
  const topLevel = ids.filter((id) => !inner.has(id));
  const writes = (id: string): Written[] => {
    const type = types.get(id)!;
    const config = configs.get(id)!;
    const kind = kindOf(type);
    if (kind === 'coding' || kind === 'llm') {
      if (kind === 'llm' && Array.isArray(config.output) && config.output.length) {
        return (config.output as Config[]).filter((f) => typeof f?.key === 'string').map((f) => ({ key: f.key as string, label: str(f.label) ?? (f.key as string), sourceStepId: id, sourceType: type }));
      }
      const key = outputKeyOf(type, config);
      return key ? [{ key, label: WRITTEN_LABELS[key] ?? humanize(key), sourceStepId: id, sourceType: type }] : [];
    }
    return [];
  };
  const nodeWrites = (id: string): Written[] => (implied.has(id) ? implied.get(id)!.flatMap(writes) : writes(id));
  const writesOf = new Map(topLevel.map((id) => [id, nodeWrites(id)]));
  const writtenAnywhere = new Set([...writesOf.values()].flat().map((w) => w.key));

  const preds = new Map<string, Set<string>>();
  const pred = (to: string, from: string) => {
    if (to === END_NODE) return;
    if (!preds.has(to)) preds.set(to, new Set());
    preds.get(to)!.add(from);
  };
  for (const e of edges.plain) if (e.from && e.to) pred(e.to, e.from);
  for (const c of edges.conditional) if (c.from && c.routes) for (const to of Object.values(c.routes)) pred(to, c.from);

  const universe = new Set([...writtenAnywhere, ...BUILTINS]);
  const inKeys = new Map<string, Set<string>>(topLevel.map((id) => [id, id === entryPoint ? new Set(BUILTINS) : new Set(universe)]));
  const outKeys = new Map<string, Set<string>>(topLevel.map((id) => [id, new Set(universe)]));
  let changed = true;
  while (changed) {
    changed = false;
    for (const id of topLevel) {
      let incoming: Set<string>;
      if (id === entryPoint) incoming = new Set(BUILTINS);
      else {
        const sources = [...(preds.get(id) ?? [])].filter((p) => outKeys.has(p)).map((p) => outKeys.get(p)!);
        incoming = sources.length ? sources.reduce((a, b) => new Set([...a].filter((k) => b.has(k)))) : new Set();
      }
      const out = new Set([...incoming, ...writesOf.get(id)!.map((w) => w.key)]);
      if (!sameSet(incoming, inKeys.get(id)!) || !sameSet(out, outKeys.get(id)!)) {
        inKeys.set(id, incoming);
        outKeys.set(id, out);
        changed = true;
      }
    }
  }

  const sourceOf = new Map<string, Written>();
  for (const w of [...writesOf.values()].flat()) if (!sourceOf.has(w.key)) sourceOf.set(w.key, w);

  const checkRead = (stepId: string, field: string, key: string, optional: boolean) => {
    const head = key.split('.')[0];
    if (head === 'item') {
      issues.push(issueOf('AGENT_STEP_READS_ITEM_OUTSIDE_FOR_EACH', { stepId, placeholder: `{${key}}` }, { stepId, field }));
      return;
    }
    if (BUILTINS.has(head)) return;
    const canRead = inKeys.get(stepId) ?? new Set<string>();
    if (canRead.has(head)) return;
    if (writtenAnywhere.has(head) && optional) return;
    if (writtenAnywhere.has(head)) issues.push(issueOf('AGENT_STEP_READS_BEFORE_WRITTEN', { stepId, key: head }, { stepId, field }));
    else issues.push(issueOf('AGENT_STEP_READS_UNWRITTEN', { stepId, key: head }, { stepId, field }));
  };
  for (const id of topLevel) {
    const template = str(configs.get(id)!.input_template);
    if (template === null) continue;
    const plain = template.replace(REQUEST_VARIABLE, '');
    const optional = new Set<string>();
    const required = plain.replace(SECTION, (_m, key: string, body: string) => {
      optional.add(key);
      for (const m of body.matchAll(PLACEHOLDER)) optional.add(m[1]);
      return '';
    });
    for (const m of required.matchAll(PLACEHOLDER)) checkRead(id, 'input_template', m[1], false);
    for (const key of optional) checkRead(id, 'input_template', key, true);
  }

  const readableKeys: Record<string, ReadableKey[]> = {};
  for (const id of topLevel) {
    const list: ReadableKey[] = Object.entries(BUILTIN_LABELS).map(([key, label]) => ({ key, label, sourceStepId: null, sourceType: 'BUILTIN', fields: [] }));
    for (const key of [...inKeys.get(id)!].filter((k) => !BUILTINS.has(k) && k !== 'memories_block').sort()) {
      const w = sourceOf.get(key);
      if (w) list.push({ key: w.key, label: w.label, sourceStepId: w.sourceStepId, sourceType: w.sourceType, fields: [] });
    }
    readableKeys[id] = list;
  }
  return { issues, readableKeys };
}

const sameSet = (a: Set<string>, b: Set<string>) => a.size === b.size && [...a].every((k) => b.has(k));

/** The proxy's checks of a create request's nodes (validateTempIds), as the first failure's code and params. */
export function tempIdProblem(nodes: { tempId: string; nodeType?: string; name?: string }[]): { code: string; params: Record<string, string> } | null {
  const seen = new Set<string>();
  for (const node of nodes) {
    if (!/^[A-Za-z0-9_-]+$/.test(node.tempId)) return { code: 'AGENT_TEMP_ID_INVALID', params: { tempId: node.tempId } };
    if (node.tempId === END_NODE) return { code: 'AGENT_TEMP_ID_RESERVED', params: {} };
    if (seen.has(node.tempId)) return { code: 'AGENT_TEMP_ID_DUPLICATE', params: { tempId: node.tempId } };
    seen.add(node.tempId);
    if (!node.nodeType || !node.nodeType.trim()) return { code: 'AGENT_NODE_TYPE_MISSING', params: { tempId: node.tempId } };
    if (!node.name || !node.name.trim()) return { code: 'AGENT_NODE_NAME_MISSING', params: { tempId: node.tempId } };
    if (kindOf(node.nodeType) === null) return { code: 'AGENT_NODE_TYPE_UNKNOWN', params: { node: node.tempId, nodeType: node.nodeType, allowed: Object.keys(NODE_KINDS).join(', ') } };
  }
  return null;
}

/** The category the proxy stores: CODE for an agent with a Coding agent step, else the stored one (never CODE). */
export function categoryOf(nodeTypes: string[], stored: string | null | undefined): string {
  if (nodeTypes.some(isCodingType)) return 'CODE';
  const upper = stored?.toUpperCase();
  return upper && upper !== 'CODE' ? upper : 'CONVERSATION';
}
