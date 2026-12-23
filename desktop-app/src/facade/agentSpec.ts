import {
  CODING_NODE_TYPE, EditorGraph, EditorGraphNode, END_NODE, NODE_KINDS, ReadableKey, RuleCheck, ValidationIssue, categoryOf, checkAgent, fillMessage, issueOf, kindOf, parseConfig,
} from './agentRules';
import { ParsedYaml, YamlError, YamlValue, parseYaml, toYaml } from './yaml';

/**
 * Agent specs on this Mac (UA-491): the YAML or JSON text an agent is shown as, exported as and
 * imported from, in the proxy's AgentSpecService format (specVersion 1: name, category,
 * maxRounds, steps with an id, a type, a name and a config, routes from START to END). A local
 * agent has Coding agent steps only, so a spec never carries helpers or instructions; the lists
 * are written empty and read, so a file from the server still reads.
 */

export const SPEC_VERSION = 1;
export const MAX_SPEC_BYTES = 256 * 1024;
export const MAX_STEPS = 200;
const DEFAULT_MAX_ROUNDS = 10;
const START = 'START';
const END = 'END';
const STEP_ID = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const TOP_KEYS = ['specVersion', 'name', 'category', 'maxRounds', 'inputName', 'steps', 'routes', 'helpers', 'instructions'];
const ROUTE_KEYS = new Set(['from', 'to', 'route', 'type', 'routes']);
const CONDITION_TYPES = ['value', 'bool', 'list_empty', 'tool_route', 'rules', 'approval'];
const CATEGORIES = ['conversation', 'code', 'memory', 'title_creator', 'instructions'];

export type SpecFormat = 'yaml' | 'json';

export type SpecObject = { [key: string]: YamlValue };

/** The proxy's AgentSpecMessage enum, for what a local spec read can raise. */
export const SPEC_MESSAGES: Record<string, string> = {
  AGENT_SPEC_FORMAT_INVALID: 'format is yaml or json.',
  AGENT_SPEC_NOT_JSON: "The spec isn't valid JSON",
  AGENT_SPEC_NOT_YAML: "The spec isn't valid YAML",
  AGENT_SPEC_EMPTY: 'The spec is empty.',
  AGENT_SPEC_ANCHORS_UNSUPPORTED: "Anchors and aliases (& and *) aren't supported.",
  AGENT_SPEC_MERGE_KEYS_UNSUPPORTED: "Merge keys (<<) aren't supported.",
  AGENT_SPEC_KEY_TWICE: "The key '{key}' appears twice.",
  AGENT_SPEC_TOO_LARGE: 'The spec is {size} KB; the most is {max} KB.',
  AGENT_SPEC_NOT_MAPPING: 'A spec is a mapping with specVersion, name, steps and routes.',
  AGENT_SPEC_KEY_UNKNOWN: "Unknown key '{key}'. A spec has {keys}.",
  AGENT_SPEC_VERSION_MISSING: 'Say which spec version this is: specVersion: {version}.',
  AGENT_SPEC_VERSION_TOO_NEW: 'Spec version {version} is newer than this app reads ({supported}).',
  AGENT_SPEC_VERSION_INVALID: "Spec version {version} doesn't exist; the first is 1.",
  AGENT_SPEC_NAME_MISSING: 'Give the agent a name.',
  AGENT_SPEC_CATEGORY_INVALID: 'category is one of {allowed}.',
  AGENT_SPEC_MAX_ROUNDS_NOT_INTEGER: 'maxRounds is a whole number.',
  AGENT_SPEC_STEPS_MISSING: 'An agent needs at least one step.',
  AGENT_SPEC_TOO_MANY_STEPS: 'The spec has {count} steps; the most is {max}.',
  AGENT_SPEC_STEP_NOT_MAPPING: 'Each step is a mapping with an id and a type.',
  AGENT_SPEC_STEP_ID_MISSING: 'Give the step an id.',
  AGENT_SPEC_STEP_ID_INVALID: "Step id '{stepId}' starts with a letter and uses only letters, digits, '-' and '_' (and isn't START or END).",
  AGENT_SPEC_STEP_ID_DUPLICATE: "Two steps have the id '{stepId}'.",
  AGENT_SPEC_STEP_TYPE_UNKNOWN: "Step '{stepId}' has type '{type}'; a step's type is one of {allowed}.",
  AGENT_SPEC_STEP_KEY_UNKNOWN: "Step '{stepId}' has an unknown key '{key}'. A step has id, type, name and config.",
  AGENT_SPEC_STEP_CONFIG_NOT_MAPPING: "Step '{stepId}' config is a mapping.",
  AGENT_SPEC_FLOW_STEPS_MISSING: "Step '{stepId}' lists the steps it runs: steps: [...].",
  AGENT_SPEC_BRANCHES_MISSING: "Step '{stepId}' lists its branches: branches: [{ steps: [...] }, ...].",
  AGENT_SPEC_BRANCH_STEPS_MISSING: "Each branch of step '{stepId}' lists its steps: { steps: [...] }.",
  AGENT_SPEC_INSTRUCTIONS_NOT_LIST: 'instructions is a list.',
  AGENT_SPEC_HELPERS_NOT_LIST: 'helpers is a list.',
  AGENT_SPEC_ROUTES_MISSING: 'List the routes between steps: routes: [{ from: START, to: <step> }, ...].',
  AGENT_SPEC_ROUTE_NOT_MAPPING: 'Each route is a mapping with from and to.',
  AGENT_SPEC_ROUTE_FROM_MISSING: 'A route needs from: START or a step id.',
  AGENT_SPEC_ROUTE_FROM_UNKNOWN: "Route from '{from}': no step has that id.",
  AGENT_SPEC_ROUTE_KEY_UNEXPECTED: "A route has from and to; '{key}' needs route: <key> to route by a value.",
  AGENT_SPEC_ROUTE_TARGET_MISSING: "Route from '{from}' needs a target: a step id or END.",
  AGENT_SPEC_ROUTE_VALUE_TARGET_MISSING: "Route '{value}' from '{from}' needs a target: a step id or END.",
  AGENT_SPEC_ROUTE_TARGET_UNKNOWN: "Route from '{from}' goes to '{target}': no step has that id.",
  AGENT_SPEC_ROUTE_VALUE_TARGET_UNKNOWN: "Route '{value}' from '{from}' goes to '{target}': no step has that id.",
  AGENT_SPEC_START_ROUTE_TWICE: 'Only one route leaves START.',
  AGENT_SPEC_START_ROUTE_BY_VALUE: 'The run starts with one step: { from: START, to: <step> }.',
  AGENT_SPEC_ROUTE_TYPE_INVALID: "A route's type is one of {allowed}.",
  AGENT_SPEC_ROUTE_KEY_MISSING: 'Say which value the route reads: route: <key>.',
  AGENT_SPEC_ENTRY_MISSING: 'Say which step runs first: { from: START, to: <step> }.',
};

/** An issue with a spec message of the proxy's, on its line. */
function specIssue(code: string, params: Record<string, string | number> = {}, where: { stepId?: string | null; field?: string | null; line?: number | null } = {}): ValidationIssue {
  const issue = issueOf(code, params, where);
  return { ...issue, message: fillMessage(SPEC_MESSAGES[code] ?? code, issue.params ?? {}) };
}

/** `name` as a spec id: lower case, words joined by `sep`, starting with a letter. */
export function slug(name: string, sep: '-' | '_'): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, sep).replace(new RegExp(`^\\${sep}+|\\${sep}+$`, 'g'), '');
  return /^[a-z]/.test(base) ? base : `step${base ? sep + base : ''}`;
}

const freeId = (base: string, taken: Set<string>, sep: string): string => {
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}${sep}${n}`)) return `${base}${sep}${n}`;
};

const humanize = (id: string) => id.replace(/[_-]+/g, ' ').trim().replace(/^./, (c) => c.toUpperCase());

interface ConditionalEdge { from?: string; condition_key?: string; condition_type?: string; routes?: Record<string, string> }

/** The editor's graph as a spec, with the node each step id stands for. */
export function specOf(graph: EditorGraph): { spec: SpecObject; stepIds: Record<string, string> } {
  const specIds = new Map<string, string>();
  const taken = new Set<string>();
  for (const node of graph.nodes) {
    const id = freeId(slug(node.name || node.nodeId, '_'), taken, '_');
    taken.add(id);
    specIds.set(node.nodeId, id);
  }
  const ref = (target: string) => (target === END_NODE ? END : specIds.get(target) ?? target);
  const steps: SpecObject[] = graph.nodes.map((node) => {
    const step: SpecObject = { id: specIds.get(node.nodeId)!, type: node.nodeType, name: node.name };
    const config = parseConfig(node.config) ?? {};
    if (Object.keys(config).length) step.config = config as SpecObject;
    return step;
  });
  const routes: SpecObject[] = [{ from: START, to: ref(graph.entryPoint) }];
  let edges: { edges?: { from: string; to: string }[]; conditional_edges?: ConditionalEdge[] } = {};
  try {
    edges = JSON.parse(graph.edges) as typeof edges;
  } catch {
    edges = {};
  }
  const outgoing = new Map<string, SpecObject[]>();
  const out = (from: string, route: SpecObject) => {
    if (!outgoing.has(from)) outgoing.set(from, []);
    outgoing.get(from)!.push(route);
  };
  for (const e of edges.edges ?? []) if (e && e.from) out(e.from, { from: ref(e.from), to: ref(e.to ?? END_NODE) });
  for (const c of edges.conditional_edges ?? []) {
    if (!c || !c.from) continue;
    const route: SpecObject = { from: ref(c.from) };
    if (c.condition_key && c.condition_type !== 'tool_route' && c.condition_type !== 'rules' && c.condition_type !== 'approval') route.route = c.condition_key;
    if (c.condition_type && c.condition_type !== 'value') route.type = c.condition_type;
    route.routes = Object.fromEntries(Object.entries(c.routes ?? {}).map(([value, target]) => [value, ref(target)]));
    out(c.from, route);
  }
  const seen = new Set<string>();
  const queue = [graph.entryPoint];
  while (queue.length) {
    const id = queue.shift()!;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const route of outgoing.get(id) ?? []) {
      routes.push(route);
      const targets = typeof route.to === 'string' ? [route.to] : Object.values((route.routes as Record<string, string>) ?? {});
      for (const t of targets) {
        const nodeId = [...specIds.entries()].find(([, s]) => s === t)?.[0];
        if (nodeId) queue.push(nodeId);
      }
    }
  }
  for (const node of graph.nodes) if (!seen.has(node.nodeId)) routes.push(...(outgoing.get(node.nodeId) ?? []));

  const spec: SpecObject = {
    specVersion: SPEC_VERSION,
    name: graph.name,
    category: categoryOf(graph.nodes.map((n) => n.nodeType), graph.category).toLowerCase(),
    maxRounds: graph.maxIterations,
  };
  if (graph.inputName) spec.inputName = graph.inputName;
  spec.steps = steps;
  spec.routes = routes;
  spec.helpers = [];
  spec.instructions = [];
  return { spec, stepIds: Object.fromEntries([...specIds.entries()].map(([nodeId, specId]) => [specId, nodeId])) };
}

export function renderSpec(spec: SpecObject, format: string): string {
  return format.toLowerCase() === 'json' ? `${JSON.stringify(spec, null, 2)}\n` : toYaml(spec);
}

export const isSpecFormat = (format: string | null | undefined): boolean => !format || ['yaml', 'yml', 'json'].includes(format.trim().toLowerCase());

/** Parses spec text as the format says, or as the text looks; the issue when it isn't valid. */
export function parseSpecText(text: string, format: string | null | undefined): { parsed: ParsedYaml } | { issue: ValidationIssue } {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > MAX_SPEC_BYTES) return { issue: specIssue('AGENT_SPEC_TOO_LARGE', { size: Math.floor(bytes / 1024), max: MAX_SPEC_BYTES / 1024 }) };
  const asJson = format?.trim().toLowerCase() === 'json' || (!format && text.trimStart().startsWith('{'));
  if (asJson) {
    try {
      const root = JSON.parse(text) as YamlValue;
      let lines: ParsedYaml | null = null;
      try {
        lines = parseYaml(text);
      } catch {
        lines = null;
      }
      return { parsed: { root, lineOf: (path) => lines?.lineOf(path) ?? null } };
    } catch (e) {
      const issue = specIssue('AGENT_SPEC_NOT_JSON');
      return { issue: { ...issue, message: `${issue.message}: ${(e as Error).message.split('\n')[0]}` } };
    }
  }
  try {
    return { parsed: parseYaml(text) };
  } catch (e) {
    if (e instanceof YamlError) {
      const issue = specIssue(e.code, e.params, { line: e.line });
      return { issue: e.detail ? { ...issue, message: `${issue.message}: ${e.detail}` } : issue };
    }
    throw e;
  }
}

interface SpecStep {
  specId: string;
  nodeId: string;
  type: string;
  name: string;
  config: Record<string, unknown>;
  path: (string | number)[];
}

/** A spec read into the editor's graph (node ids `__s1`…), the spec id of each node, and every issue, on its line. */
export interface SpecPlan {
  graph: EditorGraph;
  specIdOf: Record<string, string>;
  steps: SpecStep[];
}

export interface SpecRead {
  plan: SpecPlan | null;
  issues: ValidationIssue[];
  /** Node ids whose type the spec got wrong, already reported. */
  badTypes: Set<string>;
}

const isObject = (v: unknown): v is Record<string, YamlValue> => !!v && typeof v === 'object' && !Array.isArray(v);
const stringAt = (o: Record<string, unknown>, key: string): string | null => (typeof o[key] === 'string' ? (o[key] as string) : null);

/** Reads a parsed spec into a plan, mirroring the proxy's SpecReader; every issue is collected on its line. */
export function readSpec(parsed: ParsedYaml): SpecRead {
  const issues: ValidationIssue[] = [];
  const badTypes = new Set<string>();
  const issue = (path: (string | number)[], code: string, params: Record<string, string | number> = {}, where: { stepId?: string | null; field?: string | null } = {}) =>
    issues.push(specIssue(code, params, { ...where, line: parsed.lineOf(path) ?? (path.length ? parsed.lineOf(path.slice(0, -1)) : null) }));
  const root = parsed.root;
  if (!isObject(root)) {
    issue([], 'AGENT_SPEC_NOT_MAPPING');
    return { plan: null, issues, badTypes };
  }
  for (const key of Object.keys(root)) if (!TOP_KEYS.includes(key)) issue([key], 'AGENT_SPEC_KEY_UNKNOWN', { key, keys: TOP_KEYS.join(', ') });
  const version = root.specVersion;
  if (typeof version !== 'number' || !Number.isInteger(version)) issue(['specVersion'], 'AGENT_SPEC_VERSION_MISSING', { version: SPEC_VERSION });
  else if (version > SPEC_VERSION) issue(['specVersion'], 'AGENT_SPEC_VERSION_TOO_NEW', { version, supported: SPEC_VERSION });
  else if (version < 1) issue(['specVersion'], 'AGENT_SPEC_VERSION_INVALID', { version });
  const name = typeof root.name === 'string' ? root.name.trim() : '';
  if (!name) issue(['name'], 'AGENT_SPEC_NAME_MISSING', {}, { field: 'name' });
  let category = 'CONVERSATION';
  if (root.category !== undefined && root.category !== null) {
    const value = typeof root.category === 'string' ? root.category.trim().toLowerCase() : '';
    if (CATEGORIES.includes(value)) category = value.toUpperCase();
    else issue(['category'], 'AGENT_SPEC_CATEGORY_INVALID', { allowed: CATEGORIES.join(', ') }, { field: 'category' });
  }
  let maxRounds = DEFAULT_MAX_ROUNDS;
  if (root.maxRounds !== undefined && root.maxRounds !== null) {
    if (typeof root.maxRounds === 'number' && Number.isInteger(root.maxRounds)) maxRounds = root.maxRounds;
    else issue(['maxRounds'], 'AGENT_SPEC_MAX_ROUNDS_NOT_INTEGER', {}, { field: 'maxRounds' });
  }
  const inputName = typeof root.inputName === 'string' && root.inputName.trim() ? root.inputName.trim() : null;
  if (root.instructions !== undefined && root.instructions !== null && !Array.isArray(root.instructions)) issue(['instructions'], 'AGENT_SPEC_INSTRUCTIONS_NOT_LIST');
  if (root.helpers !== undefined && root.helpers !== null && !Array.isArray(root.helpers)) issue(['helpers'], 'AGENT_SPEC_HELPERS_NOT_LIST');

  const steps: SpecStep[] = [];
  const bySpecId = new Map<string, SpecStep>();
  const readSteps = (arr: YamlValue[], base: (string | number)[]): string[] => arr.flatMap((el, i): string[] => {
    const path = [...base, i];
    if (!isObject(el)) {
      issue(path, 'AGENT_SPEC_STEP_NOT_MAPPING');
      return [];
    }
    const specId = typeof el.id === 'string' ? el.id.trim() : '';
    if (!specId) {
      issue(path, 'AGENT_SPEC_STEP_ID_MISSING');
      return [];
    }
    if (!STEP_ID.test(specId) || specId === START || specId === END) issue([...path, 'id'], 'AGENT_SPEC_STEP_ID_INVALID', { stepId: specId }, { stepId: specId, field: 'id' });
    else if (bySpecId.has(specId)) {
      issue([...path, 'id'], 'AGENT_SPEC_STEP_ID_DUPLICATE', { stepId: specId }, { stepId: specId, field: 'id' });
      return [];
    }
    const type = typeof el.type === 'string' ? el.type.trim() : '';
    const nodeId = `__s${steps.length + 1}`;
    if (kindOf(type) === null) {
      issue([...path, 'type'], 'AGENT_SPEC_STEP_TYPE_UNKNOWN', { stepId: specId, type, allowed: Object.keys(NODE_KINDS).join(', ') }, { stepId: specId, field: 'type' });
      badTypes.add(nodeId);
    }
    const stepName = (typeof el.name === 'string' && el.name.trim()) || humanize(specId);
    const step: SpecStep = { specId, nodeId, type, name: stepName, config: {}, path };
    steps.push(step);
    bySpecId.set(specId, step);
    const config: Record<string, unknown> = {};
    if (type === 'FOR_EACH' || type === 'LOOP' || type === 'PARALLEL') {
      if (isObject(el.config)) Object.assign(config, el.config);
      for (const [k, v] of Object.entries(el)) if (!['id', 'type', 'name', 'config', 'steps', 'branches'].includes(k)) config[k] = v;
      if (type === 'PARALLEL') {
        if (!Array.isArray(el.branches)) issue(path, 'AGENT_SPEC_BRANCHES_MISSING', { stepId: specId }, { stepId: specId, field: 'branches' });
        config.branches = (Array.isArray(el.branches) ? el.branches : []).map((branch, b) => {
          const inner = isObject(branch) && Array.isArray(branch.steps) ? branch.steps : null;
          if (!inner) issue([...path, 'branches', b], 'AGENT_SPEC_BRANCH_STEPS_MISSING', { stepId: specId }, { stepId: specId, field: 'branches' });
          return readSteps(inner ?? [], [...path, 'branches', b, 'steps']);
        });
      } else {
        if (!Array.isArray(el.steps)) issue(path, 'AGENT_SPEC_FLOW_STEPS_MISSING', { stepId: specId }, { stepId: specId, field: 'steps' });
        config.steps = readSteps(Array.isArray(el.steps) ? el.steps : [], [...path, 'steps']);
      }
    } else {
      for (const k of Object.keys(el)) if (!['id', 'type', 'name', 'config'].includes(k)) issue([...path, k], 'AGENT_SPEC_STEP_KEY_UNKNOWN', { stepId: specId, key: k }, { stepId: specId, field: k });
      if (el.config !== undefined && el.config !== null) {
        if (isObject(el.config)) Object.assign(config, el.config);
        else issue([...path, 'config'], 'AGENT_SPEC_STEP_CONFIG_NOT_MAPPING', { stepId: specId }, { stepId: specId, field: 'config' });
      }
    }
    step.config = config;
    return [nodeId];
  });

  if (!Array.isArray(root.steps) || root.steps.length === 0) {
    issue(['steps'], 'AGENT_SPEC_STEPS_MISSING');
    return { plan: null, issues, badTypes };
  }
  readSteps(root.steps, ['steps']);
  if (category === 'CODE' && !steps.some((s) => s.type === CODING_NODE_TYPE)) issue(['category'], 'AGENT_CATEGORY_CODE_NEEDS_CODING_STEP', {}, { field: 'category' });
  if (steps.length > MAX_STEPS) issue(['steps'], 'AGENT_SPEC_TOO_MANY_STEPS', { count: steps.length, max: MAX_STEPS });

  if (!Array.isArray(root.routes)) {
    issue(['routes'], 'AGENT_SPEC_ROUTES_MISSING');
    return { plan: null, issues, badTypes };
  }
  let entry: string | null = null;
  const plain: { from: string; to: string }[] = [];
  const conditional: ConditionalEdge[] = [];
  const target = (raw: unknown, path: (string | number)[], from: string, value: string | null): string | null => {
    const to = typeof raw === 'string' ? raw.trim() : '';
    if (!to) {
      if (value === null) issue(path, 'AGENT_SPEC_ROUTE_TARGET_MISSING', { from });
      else issue(path, 'AGENT_SPEC_ROUTE_VALUE_TARGET_MISSING', { from, value });
      return null;
    }
    if (to === END) return END_NODE;
    const step = bySpecId.get(to);
    if (!step) {
      if (value === null) issue(path, 'AGENT_SPEC_ROUTE_TARGET_UNKNOWN', { from, target: to });
      else issue(path, 'AGENT_SPEC_ROUTE_VALUE_TARGET_UNKNOWN', { from, value, target: to });
      return null;
    }
    return step.nodeId;
  };
  root.routes.forEach((item, i) => {
    const path = ['routes', i];
    if (!isObject(item)) {
      issue(path, 'AGENT_SPEC_ROUTE_NOT_MAPPING');
      return;
    }
    const from = stringAt(item, 'from');
    const fromStep = from ? bySpecId.get(from) : undefined;
    if (from !== START && !fromStep) {
      if (from === null) issue(path, 'AGENT_SPEC_ROUTE_FROM_MISSING');
      else issue(path, 'AGENT_SPEC_ROUTE_FROM_UNKNOWN', { from });
      return;
    }
    const isConditional = 'route' in item || 'type' in item || isObject(item.routes);
    if (!isConditional) {
      for (const k of Object.keys(item)) if (k !== 'from' && k !== 'to') issue([...path, k], 'AGENT_SPEC_ROUTE_KEY_UNEXPECTED', { key: k });
      const to = target(item.to, path, from!, null);
      if (to === null) return;
      if (from === START) {
        if (entry !== null) issue(path, 'AGENT_SPEC_START_ROUTE_TWICE');
        else entry = to;
      } else plain.push({ from: fromStep!.nodeId, to });
      return;
    }
    if (!fromStep) {
      issue(path, 'AGENT_SPEC_START_ROUTE_BY_VALUE');
      return;
    }
    const type = stringAt(item, 'type') ?? 'value';
    if (!CONDITION_TYPES.includes(type)) issue([...path, 'type'], 'AGENT_SPEC_ROUTE_TYPE_INVALID', { allowed: CONDITION_TYPES.join(', ') }, { stepId: fromStep.specId, field: 'routes' });
    const key = type === 'rules' || type === 'approval' ? null : stringAt(item, 'route');
    if (key === null && type !== 'tool_route' && type !== 'rules' && type !== 'approval') issue(path, 'AGENT_SPEC_ROUTE_KEY_MISSING', {}, { stepId: fromStep.specId, field: 'routes' });
    const values = isObject(item.routes) ? item.routes : Object.fromEntries(Object.entries(item).filter(([k]) => !ROUTE_KEYS.has(k)));
    const routes: Record<string, string> = {};
    for (const [value, raw] of Object.entries(values)) {
      const to = target(raw, path, from!, value);
      if (to !== null) routes[value] = to;
    }
    const edge: ConditionalEdge = { from: fromStep.nodeId };
    if (key !== null) edge.condition_key = key;
    edge.condition_type = type;
    edge.routes = routes;
    conditional.push(edge);
  });
  if (entry === null) {
    issue(['routes'], 'AGENT_SPEC_ENTRY_MISSING', {}, { field: 'routes' });
    return { plan: null, issues, badTypes };
  }
  const graph: EditorGraph = {
    name,
    category: categoryOf(steps.map((s) => s.type), category),
    maxIterations: maxRounds,
    inputName,
    entryPoint: entry,
    edges: JSON.stringify({ edges: plain, conditional_edges: conditional }),
    nodes: steps.map((s): EditorGraphNode => ({ nodeId: s.nodeId, nodeType: s.type, name: s.name, config: JSON.stringify(s.config) })),
    layout: null,
  };
  return { plan: { graph, specIdOf: Object.fromEntries(steps.map((s) => [s.nodeId, s.specId])), steps }, issues, badTypes };
}

/** The proxy's AgentSpecCheckResponse. */
export interface SpecCheck {
  valid: boolean;
  issues: ValidationIssue[];
  readableKeys: Record<string, ReadableKey[]>;
  graph: EditorGraph | null;
  warnings: ValidationIssue[];
  /** The plan behind a valid spec, for an import. */
  plan: SpecPlan | null;
}

/** Checks spec text: the reader's issues on their lines, then the agent's rules in the spec's terms. Writes nothing. */
export function checkSpecText(text: string, format: string | null | undefined, stepIds?: Record<string, string> | null): SpecCheck {
  const none = (issues: ValidationIssue[]): SpecCheck => ({ valid: false, issues, readableKeys: {}, graph: null, warnings: [], plan: null });
  const parsed = parseSpecText(text, format);
  if ('issue' in parsed) return none([parsed.issue]);
  const read = readSpec(parsed.parsed);
  if (!read.plan) return none(read.issues);
  const { plan } = read;
  const specIdOf = (nodeId: string | null) => (nodeId === null ? null : plan.specIdOf[nodeId] ?? nodeId);
  const inSpecTerms = (i: ValidationIssue): ValidationIssue => {
    const step = i.stepId ? plan.steps.find((s) => s.nodeId === i.stepId) : undefined;
    const field = i.field === 'nodeType' ? 'type' : i.field === 'maxIterations' ? 'maxRounds' : i.field === 'edges' || i.field === 'entryPoint' ? 'routes' : i.field;
    const lineOf = parsed.parsed.lineOf;
    const settingLine = field && field !== 'config' && field !== 'tools' ? lineOf([...step?.path ?? [], field]) ?? lineOf([...step?.path ?? [], 'config', field]) : null;
    const line = step ? settingLine ?? lineOf([...step.path, 'config']) ?? lineOf(step.path) : field ? lineOf([field]) : null;
    const message = i.message.replace(/'__[st]\d+'/g, (m) => `'${specIdOf(m.slice(1, -1))}'`).replace(/__end__/g, END);
    const params = i.params ? Object.fromEntries(Object.entries(i.params).map(([k, v]) => [k, /^__[st]\d+$/.test(v) ? specIdOf(v)! : v])) : null;
    return { ...i, stepId: specIdOf(i.stepId), field, line, message, params };
  };
  const check: RuleCheck = checkAgent(plan.graph);
  const saidAlready = (i: ValidationIssue) => (i.field === 'nodeType' && !!i.stepId && read.badTypes.has(i.stepId))
    || i.code === 'AGENT_CONDITIONAL_EDGE_TYPE_INVALID' || (i.code === 'AGENT_NAME_BLANK' && !plan.graph.name);
  const issues = [...read.issues, ...check.issues.filter((i) => !saidAlready(i)).map(inSpecTerms)];
  const readableKeys = Object.fromEntries(Object.entries(check.readableKeys).map(([id, keys]) => [specIdOf(id)!, keys.map((k) => ({ ...k, sourceStepId: specIdOf(k.sourceStepId) }))]));
  const valid = issues.length === 0;
  let graph: EditorGraph | null = null;
  if (valid && stepIds) {
    let fresh = 0;
    const idFor = (specId: string) => stepIds[specId] ?? `new-${++fresh}`;
    const nodeIdOf = Object.fromEntries(plan.steps.map((s) => [s.nodeId, idFor(s.specId)]));
    graph = remapGraph(plan.graph, nodeIdOf);
  }
  return { valid, issues, readableKeys, graph, warnings: check.warnings.map(inSpecTerms), plan: valid ? plan : null };
}

/** The graph with each node id replaced in its nodes, entry point, edges and the steps that list steps. */
export function remapGraph(graph: EditorGraph, idOf: Record<string, string>): EditorGraph {
  const map = (id: string) => idOf[id] ?? id;
  const edges = JSON.parse(graph.edges) as { edges?: { from: string; to: string }[]; conditional_edges?: ConditionalEdge[] };
  return {
    ...graph,
    entryPoint: map(graph.entryPoint),
    edges: JSON.stringify({
      edges: (edges.edges ?? []).map((e) => ({ from: map(e.from), to: map(e.to) })),
      conditional_edges: (edges.conditional_edges ?? []).map((c) => ({ ...c, from: map(c.from!), routes: Object.fromEntries(Object.entries(c.routes ?? {}).map(([v, t]) => [v, map(t)])) })),
    }),
    nodes: graph.nodes.map((n) => {
      const config = parseConfig(n.config) ?? {};
      if (Array.isArray(config.steps)) config.steps = (config.steps as string[]).map(map);
      if (Array.isArray(config.branches)) config.branches = (config.branches as string[][]).map((b) => b.map(map));
      return { ...n, nodeId: map(n.nodeId), config: JSON.stringify(config) };
    }),
  };
}
