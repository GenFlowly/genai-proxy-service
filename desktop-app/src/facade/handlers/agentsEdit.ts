import crypto from 'crypto';
import type { AgentVersion, BuildStore, Partition } from '../../store/buildStore';
import type { FacadeRequest, Handler, RouteParams } from '../types';
import { EditorGraph, EditorGraphNode, RuleCheck, ValidationIssue, categoryOf, checkAgent, needsAccount, tempIdProblem } from '../agentRules';
import { SpecPlan, checkSpecText, isSpecFormat, remapGraph, renderSpec, slug, specOf } from '../agentSpec';
import { VERSIONED_AGENTS } from '../routes';
import { AgentCatalog, AgentSpec, BUNDLED_PREFIX, normalizeAgent } from './agents';
import { newRev } from './items';
import { MessageKey, bodyOf, isString, json, noContent, refuse } from './replies';

/** Starts a Try it run of a local agent: the orchestrator's job (handlers/generate.ts), injected here. */
export type StartTestRun = (spec: Required<AgentSpec>, prompt: string, request: FacadeRequest) => Promise<Response>;

export interface AgentsEditDeps {
  catalog: AgentCatalog;
  startTestRun?: StartTestRun;
  /** The id a new local agent gets; a UUID by default. */
  newId?: () => string;
}

/** Why a version was made (the proxy's VersionReason). */
export type VersionReason = 'BASELINE' | 'CREATED' | 'COMMITTED' | 'RESTORED' | 'FORKED' | 'IMPORTED';

/** What an agent version keeps in the store: the agent as the editor holds it, and who made it why. */
export interface VersionRecord {
  snapshot: EditorGraph;
  reason: VersionReason;
  message: string | null;
  details: Record<string, string>;
  authorId: string;
  authorName: string | null;
}

/** What a draft keeps in the store (the proxy's draft row). */
export interface DraftRecord {
  baseVersion: number;
  /** Names this save, for the next change to send back (items.ts newRev). */
  rev: number;
  snapshot: EditorGraph;
  restoredFrom: number | null;
}

const DEFAULT_MAX_ITERATIONS = 10;
const DEFAULT_PAGE = 50;
const MAX_PAGE = 100;

/** The node id form the proxy mints, so a local step's id looks like any other. */
export const newNodeId = (): string => `NOD${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;

const isBundled = (agent: Pick<AgentSpec, 'graphId' | 'isSystem'>) => agent.graphId.startsWith(BUNDLED_PREFIX) || agent.isSystem === true;

/** The agent as the editor holds it: what a version and a draft keep. */
export function snapshotOf(agent: Required<AgentSpec>): EditorGraph {
  return {
    name: agent.name,
    category: agent.category,
    maxIterations: agent.maxIterations,
    inputName: agent.inputName,
    entryPoint: agent.entryPoint,
    edges: agent.edges,
    nodes: agent.nodes.map((n) => ({ nodeId: n.nodeId, nodeType: n.nodeType, name: n.name, config: n.config })),
    layout: agent.layout,
  };
}

/** A snapshot as the proxy's AgentResponse, every field present. */
export function agentOf(snapshot: EditorGraph, meta: { graphId: string; isDefault: boolean; createdAt: string; updatedAt: string; version: number }): Required<AgentSpec> {
  return normalizeAgent({
    graphId: meta.graphId,
    name: snapshot.name,
    isDefault: meta.isDefault,
    entryPoint: snapshot.entryPoint,
    maxIterations: snapshot.maxIterations,
    edges: snapshot.edges,
    nodes: snapshot.nodes.map((n) => ({ ...n, instructionName: null })),
    layout: snapshot.layout ?? null,
    inputName: snapshot.inputName ?? null,
    isSystem: false,
    requestType: null,
    category: categoryOf(snapshot.nodes.map((n) => n.nodeType), snapshot.category),
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    version: meta.version,
    usageCount: 0,
    lastUsedAt: null,
    isTemplate: false,
  });
}

const isNode = (value: unknown): value is EditorGraphNode => {
  const n = value as EditorGraphNode;
  return !!n && typeof n === 'object' && isString(n.nodeId) && isString(n.nodeType) && isString(n.name) && (n.config === undefined || isString(n.config));
};

/** The editor's graph from a request body, or null when it isn't one. */
export function graphOf(value: unknown): EditorGraph | null {
  const g = value as EditorGraph;
  if (!g || typeof g !== 'object' || !isString(g.name) || !isString(g.entryPoint) || !isString(g.edges) || !Array.isArray(g.nodes) || !g.nodes.every(isNode)) return null;
  if (g.maxIterations !== undefined && typeof g.maxIterations !== 'number') return null;
  return {
    name: g.name,
    category: isString(g.category) ? g.category : null,
    maxIterations: g.maxIterations ?? DEFAULT_MAX_ITERATIONS,
    inputName: normalizeInputName(g.inputName),
    entryPoint: g.entryPoint,
    edges: g.edges,
    nodes: g.nodes.map((n) => ({ nodeId: n.nodeId, nodeType: n.nodeType, name: n.name, config: n.config ?? '{}' })),
    layout: isString(g.layout) ? g.layout : null,
  };
}

/** The agent's name for the person's message: trimmed, up to 60 characters, null when blank (AgentInputName). */
function normalizeInputName(value: unknown): string | null {
  const text = isString(value) ? value.trim().slice(0, 60) : '';
  return text || null;
}

/** The canvas layout with each node id replaced. */
function remapLayout(layout: string | null | undefined, idOf: Record<string, string>): string | null {
  if (!layout) return null;
  try {
    const parsed = JSON.parse(layout) as { positions?: Record<string, unknown> };
    if (parsed && typeof parsed === 'object' && parsed.positions && typeof parsed.positions === 'object') {
      parsed.positions = Object.fromEntries(Object.entries(parsed.positions).map(([id, p]) => [idOf[id] ?? id, p]));
    }
    return JSON.stringify(parsed);
  } catch {
    return layout;
  }
}

/** The proxy's AgentValidationErrorResponse: every issue, the first as the error. */
function validationError(issues: ValidationIssue[]): Response {
  const first = issues[0];
  return json({ error: first.message, issues, code: first.code, params: first.params }, 400);
}

/** How a check that found issues is refused: the account for a step that needs it, else the issues. */
function refusalOf(check: Pick<RuleCheck, 'issues'>): Response | null {
  if (check.issues.length === 0) return null;
  if (check.issues.some(needsAccount)) return refuse(403, 'LOGIN_REQUIRED', { feature: 'steps' });
  return validationError(check.issues);
}

/** The proxy's AgentValidationResponse from a check. */
const validationOf = (check: RuleCheck) => ({ valid: check.valid, issues: check.issues, readableKeys: check.readableKeys, warnings: check.warnings });

function authorOf(request: FacadeRequest): { id: string; name: string | null } {
  return request.identity.mode === 'none' ? { id: request.partition, name: null } : { id: request.identity.user.id, name: request.identity.user.name };
}

const recordOf = (version: AgentVersion): VersionRecord | null => {
  const r = version.spec as VersionRecord;
  return r && typeof r === 'object' && r.snapshot && typeof r.snapshot === 'object' ? r : null;
};

const draftOf = (entry: { draft: unknown; updatedAt: string } | null): (DraftRecord & { updatedAt: string }) | null => {
  const d = entry?.draft as DraftRecord | undefined;
  return entry && d && typeof d === 'object' && typeof d.rev === 'number' && d.snapshot ? { ...d, updatedAt: entry.updatedAt } : null;
};

/**
 * The agent-editing routes of the Build space, answered on this Mac (UA-491, design rules 17, 18
 * and 20): making, changing, forking, deleting, checking, importing and exporting Code agents,
 * their drafts and versions, and Try it. An agent with any step but a Coding agent step needs
 * the account, so it is refused with LOGIN_REQUIRED. Every write goes whole into the Build store,
 * which marks it for sync.
 */
export function agentsEditHandlers(store: BuildStore, deps: AgentsEditDeps): Record<string, Handler> {
  const { catalog } = deps;
  const newId = deps.newId ?? (() => crypto.randomUUID());

  const notFound = (graphId: string) => refuse(404, 'AGENT_GRAPH_NOT_FOUND', { graphId });

  /** Puts a snapshot in as a local agent and records its version; the agent as the proxy serves it. */
  const commit = (
    partition: Partition, graphId: string, snapshot: EditorGraph, meta: { isDefault: boolean; createdAt: string | null; version: number },
    record: Omit<VersionRecord, 'snapshot'>,
  ): Required<AgentSpec> => {
    // A later version never carries an earlier or equal time than the one it follows, even inside one millisecond or
    // with the clock set back: the time says which of two versions came last.
    const before = store.agent(partition, graphId)?.updatedAt;
    const clock = Date.now();
    const now = new Date(before && Date.parse(before) >= clock ? Date.parse(before) + 1 : clock).toISOString();
    const version = meta.version;
    const agent = agentOf(snapshot, { graphId, isDefault: meta.isDefault, createdAt: meta.createdAt ?? now, updatedAt: now, version });
    store.putAgent(partition, { id: graphId, spec: agent, origin: 'local', updatedAt: now });
    store.addVersion(partition, graphId, { snapshot, ...record } satisfies VersionRecord);
    return agent;
  };

  /** A create request's nodes with fresh ids, as a snapshot ready to check; or the refusal. */
  const snapshotFromRequest = (body: Record<string, unknown>): { snapshot: EditorGraph; isDefault: boolean } | Response => {
    const name = isString(body.name) ? body.name : '';
    if (!name.trim()) return refuse(400, 'AGENT_NAME_BLANK');
    const nodes = Array.isArray(body.nodes) ? body.nodes : null;
    if (!nodes || !nodes.every((n) => n && typeof n === 'object' && isString((n as { tempId: unknown }).tempId))) return refuse(400, 'INVALID_REQUEST_FORMAT');
    if (nodes.length === 0) return refuse(400, 'AGENT_NODES_EMPTY');
    const temp = nodes as { tempId: string; nodeType?: string; name?: string; config?: string }[];
    const problem = tempIdProblem(temp);
    if (problem) return refuse(400, problem.code as MessageKey, problem.params);
    if (!isString(body.entryPoint) || !isString(body.edges)) return refuse(400, 'INVALID_REQUEST_FORMAT');
    if (body.maxIterations !== undefined && typeof body.maxIterations !== 'number') return refuse(400, 'INVALID_REQUEST_FORMAT');
    const idOf = Object.fromEntries(temp.map((n) => [n.tempId, newNodeId()]));
    const graph = remapGraph({
      name,
      category: isString(body.category) ? body.category : null,
      maxIterations: (body.maxIterations as number | undefined) ?? DEFAULT_MAX_ITERATIONS,
      inputName: normalizeInputName(body.inputName),
      entryPoint: body.entryPoint,
      edges: body.edges,
      nodes: temp.map((n) => ({ nodeId: n.tempId, nodeType: n.nodeType!, name: n.name!, config: isString(n.config) ? n.config : '{}' })),
      layout: null,
    }, idOf);
    graph.layout = remapLayout(isString(body.layout) ? body.layout : null, idOf);
    return { snapshot: graph, isDefault: body.isDefault === true };
  };

  /** A spec plan's graph with fresh node ids, ready to store. */
  const snapshotFromPlan = (plan: SpecPlan): EditorGraph => remapGraph(plan.graph, Object.fromEntries(plan.steps.map((s) => [s.nodeId, newNodeId()])));

  const versionList = (partition: Partition, agent: Required<AgentSpec>): (VersionRecord & { version: number; createdAt: string })[] => {
    const stored = store.versions(partition, agent.graphId).map((v) => ({ version: v.version, createdAt: v.createdAt, record: recordOf(v) })).filter((v) => v.record);
    if (stored.length) return stored.map((v) => ({ ...v.record!, version: v.version, createdAt: v.createdAt }));
    return [{
      snapshot: snapshotOf(agent), reason: 'BASELINE', message: null, details: {}, authorId: isBundled(agent) ? 'system' : partition, authorName: null,
      version: agent.version, createdAt: agent.updatedAt ?? agent.createdAt ?? new Date().toISOString(),
    }];
  };

  const summaryOf = (v: VersionRecord & { version: number; createdAt: string }) => ({
    version: v.version, createdAt: v.createdAt, authorId: v.authorId, authorName: v.authorName, reason: v.reason, message: v.message, details: v.details,
  });

  const draftSummary = (d: DraftRecord & { updatedAt: string }) => ({ baseVersion: d.baseVersion, rev: d.rev, updatedAt: d.updatedAt, restoredFrom: d.restoredFrom });

  const draftResponse = (agent: Required<AgentSpec>, draft: (DraftRecord & { updatedAt: string }) | null) => ({
    publishedVersion: agent.version,
    draft: draft ? draftSummary(draft) : null,
    snapshot: draft ? draft.snapshot : null,
  });

  /** The versioned agent a request names, or the refusal: another kind of item needs the account. */
  const versioned = (request: FacadeRequest, params: RouteParams): { agent: Required<AgentSpec>; editable: boolean } | Response => {
    if (params.type !== VERSIONED_AGENTS) return refuse(403, request.identity.mode === 'cached' ? 'OFFLINE' : 'LOGIN_REQUIRED', { feature: 'account' });
    const agent = catalog.get(request.partition, params.entityId);
    if (!agent) return refuse(404, 'VERSION_ITEM_NOT_FOUND');
    return { agent, editable: !isBundled(agent) };
  };

  const saveDraft = (partition: Partition, graphId: string, draft: DraftRecord): DraftRecord & { updatedAt: string } => {
    store.saveDraft(partition, graphId, draft);
    return draftOf(store.draft(partition, graphId))!;
  };

  return {
    /** POST /agents/graph: a new local Code agent, its nodes under fresh ids, as its first version. */
    'agents.create': async (request) => {
      const body = await bodyOf(request);
      if (!body) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const prepared = snapshotFromRequest(body);
      if (prepared instanceof Response) return prepared;
      const refused = refusalOf(checkAgent(prepared.snapshot));
      if (refused) return refused;
      const author = authorOf(request);
      const agent = commit(request.partition, newId(), prepared.snapshot, { isDefault: prepared.isDefault, createdAt: null, version: 1 },
        { reason: 'CREATED', message: null, details: {}, authorId: author.id, authorName: author.name });
      return json(agent);
    },

    /** PUT /agents/:graphId: the proxy's partial update, committed as the next version. */
    'agents.update': async (request, params) => {
      const current = catalog.get(request.partition, params.graphId);
      if (!current) return notFound(params.graphId);
      if (isBundled(current)) return refuse(403, 'FORBIDDEN');
      const body = await bodyOf(request);
      if (!body) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const snapshot = snapshotOf(current);
      const currentIds = new Set(snapshot.nodes.map((n) => n.nodeId));
      const removeIds = body.removeNodeIds === undefined ? [] : Array.isArray(body.removeNodeIds) && body.removeNodeIds.every(isString) ? (body.removeNodeIds as string[]) : null;
      if (!removeIds) return refuse(400, 'INVALID_REQUEST_FORMAT');
      for (const id of removeIds) if (!currentIds.has(id)) return refuse(400, 'AGENT_REMOVE_NODE_NOT_IN_GRAPH', { nodeId: id, graphId: params.graphId });
      const added = body.addNodes === undefined ? [] : Array.isArray(body.addNodes) ? (body.addNodes as { tempId: string; nodeType?: string; name?: string; config?: string }[]) : null;
      if (!added || !added.every((n) => n && typeof n === 'object' && isString(n.tempId))) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const problem = tempIdProblem(added);
      if (problem) return refuse(400, problem.code as MessageKey, problem.params);
      for (const n of added) if (currentIds.has(n.tempId)) return refuse(400, 'AGENT_ADD_NODE_TEMP_ID_TAKEN', { tempId: n.tempId });
      const patches = body.nodes === undefined ? [] : Array.isArray(body.nodes) ? (body.nodes as { nodeId: string; name?: string; config?: string }[]) : null;
      if (!patches || !patches.every((p) => p && typeof p === 'object' && isString(p.nodeId))) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const removed = new Set(removeIds);
      for (const p of patches) {
        if (removed.has(p.nodeId)) return refuse(400, 'AGENT_NODE_REMOVED_AND_PATCHED', { nodeId: p.nodeId });
        if (!currentIds.has(p.nodeId)) return refuse(400, 'AGENT_NODE_NOT_IN_GRAPH', { nodeId: p.nodeId, graphId: params.graphId });
      }
      if ((body.name !== undefined && !isString(body.name)) || (body.maxIterations !== undefined && typeof body.maxIterations !== 'number')
        || (body.entryPoint !== undefined && !isString(body.entryPoint)) || (body.edges !== undefined && !isString(body.edges))
        || (body.layout !== undefined && !isString(body.layout)) || (body.isDefault !== undefined && typeof body.isDefault !== 'boolean')) {
        return refuse(400, 'INVALID_REQUEST_FORMAT');
      }
      const patchOf = new Map(patches.map((p) => [p.nodeId, p]));
      const idOf = Object.fromEntries(added.map((n) => [n.tempId, newNodeId()]));
      const nodes: EditorGraphNode[] = [
        ...snapshot.nodes.filter((n) => !removed.has(n.nodeId)).map((n) => {
          const patch = patchOf.get(n.nodeId);
          return patch ? { ...n, name: isString(patch.name) ? patch.name : n.name, config: isString(patch.config) ? patch.config : n.config } : n;
        }),
        ...added.map((n) => ({ nodeId: n.tempId, nodeType: n.nodeType!, name: n.name!, config: isString(n.config) ? n.config : '{}' })),
      ];
      const next = remapGraph({
        name: isString(body.name) ? body.name : snapshot.name,
        category: isString(body.category) ? body.category : snapshot.category,
        maxIterations: (body.maxIterations as number | undefined) ?? snapshot.maxIterations,
        inputName: body.inputName === undefined ? snapshot.inputName : normalizeInputName(body.inputName),
        entryPoint: (body.entryPoint as string | undefined) ?? snapshot.entryPoint,
        edges: (body.edges as string | undefined) ?? snapshot.edges,
        nodes,
        layout: null,
      }, idOf);
      next.layout = remapLayout((body.layout as string | undefined) ?? snapshot.layout, idOf);
      const refused = refusalOf(checkAgent(next));
      if (refused) return refused;
      const author = authorOf(request);
      const agent = commit(request.partition, params.graphId, next, { isDefault: (body.isDefault as boolean | undefined) ?? current.isDefault, createdAt: current.createdAt, version: current.version + 1 },
        { reason: 'COMMITTED', message: null, details: {}, authorId: author.id, authorName: author.name });
      return json(agent);
    },

    /** DELETE /agents/:graphId → 204; a bundled default can't go. */
    'agents.delete': async (request, params) => {
      const agent = catalog.get(request.partition, params.graphId);
      if (!agent || isBundled(agent)) return notFound(params.graphId);
      store.deleteAgent(request.partition, params.graphId);
      return noContent();
    },

    /** POST /agents/:graphId/fork: a bundled default as a local agent of your own, named after it → 201. */
    'agents.fork': async (request, params) => {
      const source = catalog.get(request.partition, params.graphId);
      if (!source || !isBundled(source)) return notFound(params.graphId);
      const snapshot = remapGraph({ ...snapshotOf(source), name: `${source.name}-${source.version}-forked` }, Object.fromEntries(source.nodes.map((n) => [n.nodeId, newNodeId()])));
      const author = authorOf(request);
      const agent = commit(request.partition, newId(), snapshot, { isDefault: false, createdAt: null, version: 1 },
        { reason: 'FORKED', message: null, details: { forkedFrom: source.graphId, forkedFromVersion: String(source.version) }, authorId: author.id, authorName: author.name });
      return json(agent, 201);
    },

    /** GET /agents/:graphId/validation: every issue with the saved agent and what each step can read. */
    'agents.validation': async (request, params) => {
      const agent = catalog.get(request.partition, params.graphId);
      if (!agent) return notFound(params.graphId);
      return json(validationOf(checkAgent(snapshotOf(agent))));
    },

    /** POST /agents/check {graph}: the editor's agent, saved or not; a step that needs the account is an issue here. */
    'agents.check': async (request) => {
      const body = await bodyOf(request);
      const graph = body ? graphOf(body.graph) : null;
      if (!graph) return refuse(400, 'INVALID_REQUEST_FORMAT');
      return json(validationOf(checkAgent(graph)));
    },

    /** POST /agents/validate {spec, format, stepIds}: checks spec text; with the editor's step ids, a valid spec comes back as its graph. */
    'agents.specValidate': async (request) => {
      const body = await bodyOf(request);
      if (!body) return refuse(400, 'INVALID_REQUEST_FORMAT');
      if (!isString(body.spec)) return refuse(400, 'MISSING_PARAMETER', { name: 'spec' });
      const format = isString(body.format) ? body.format : null;
      if (!isSpecFormat(format)) return refuse(400, 'AGENT_SPEC_FORMAT_INVALID');
      const stepIds = body.stepIds && typeof body.stepIds === 'object' && !Array.isArray(body.stepIds) ? (body.stepIds as Record<string, string>) : null;
      const check = checkSpecText(body.spec, format, stepIds);
      return json({ valid: check.valid, issues: check.issues, readableKeys: check.readableKeys, graph: check.graph, warnings: check.warnings });
    },

    /** POST /agents/spec {graph, format}: the editor's agent as spec text, with the node each step id stands for. */
    'agents.spec': async (request) => {
      const body = await bodyOf(request);
      const graph = body ? graphOf(body.graph) : null;
      if (!graph) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const format = isString(body!.format) ? body!.format.toLowerCase() : 'yaml';
      if (format !== 'yaml' && format !== 'json') return refuse(400, 'AGENT_SPEC_FORMAT_INVALID');
      const { spec, stepIds } = specOf(graph);
      return json({ spec: renderSpec(spec, format), stepIds });
    },

    /** POST /agents/import {spec, format}: a coding-only spec as a new local agent; a spec with issues writes nothing. */
    'agents.import': async (request) => {
      const body = await bodyOf(request);
      if (!body) return refuse(400, 'INVALID_REQUEST_FORMAT');
      if (!isString(body.spec)) return refuse(400, 'MISSING_PARAMETER', { name: 'spec' });
      const format = isString(body.format) ? body.format : null;
      if (!isSpecFormat(format)) return refuse(400, 'AGENT_SPEC_FORMAT_INVALID');
      const check = checkSpecText(body.spec, format);
      if (!check.plan) return refusalOf(check) ?? refuse(400, 'INVALID_REQUEST_FORMAT');
      const author = authorOf(request);
      const agent = commit(request.partition, newId(), snapshotFromPlan(check.plan), { isDefault: false, createdAt: null, version: 1 },
        { reason: 'IMPORTED', message: null, details: {}, authorId: author.id, authorName: author.name });
      return json({ agent, helpersCreated: [], helpersReused: [], instructionsCreated: [], instructionsReused: [] });
    },

    /** GET /agents/:graphId/export?format=yaml|json: the saved agent as a spec file. */
    'agents.export': async (request, params) => {
      const format = (request.query.get('format') ?? 'yaml').toLowerCase();
      if (format !== 'yaml' && format !== 'json') return refuse(400, 'AGENT_SPEC_FORMAT_INVALID');
      const agent = catalog.get(request.partition, params.graphId);
      if (!agent) return notFound(params.graphId);
      const text = renderSpec(specOf(snapshotOf(agent)).spec, format);
      return new Response(text, {
        status: 200,
        headers: {
          'content-type': format === 'json' ? 'application/json' : 'application/yaml',
          'content-disposition': `attachment; filename="${slug(agent.name, '-')}.agent.${format}"`,
        },
      });
    },

    /** GET /versioning/agents/:entityId/draft: your unpublished changes, or none. */
    'versioning.draftGet': async (request, params) => {
      const found = versioned(request, params);
      if (found instanceof Response) return found;
      return json(draftResponse(found.agent, found.editable ? draftOf(store.draft(request.partition, found.agent.graphId)) : null));
    },

    /** PUT /versioning/agents/:entityId/draft {baseVersion, rev, snapshot}: replaces your draft at rev; 409 when it moved. */
    'versioning.draftPut': async (request, params) => {
      const found = versioned(request, params);
      if (found instanceof Response) return found;
      if (!found.editable) return refuse(403, 'VERSION_NOT_EDITABLE');
      const body = await bodyOf(request);
      if (!body || typeof body.baseVersion !== 'number' || (body.rev !== undefined && body.rev !== null && typeof body.rev !== 'number')) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const snapshot = graphOf(body.snapshot);
      if (!snapshot) return refuse(400, 'VERSION_DRAFT_INVALID', { problem: 'it is not an agent' });
      const current = draftOf(store.draft(request.partition, found.agent.graphId));
      if ((current?.rev ?? null) !== ((body.rev as number | null | undefined) ?? null)) return refuse(409, 'VERSION_DRAFT_CHANGED');
      const saved = saveDraft(request.partition, found.agent.graphId, { baseVersion: body.baseVersion, rev: newRev(), snapshot, restoredFrom: current?.restoredFrom ?? null });
      return json(draftResponse(found.agent, saved));
    },

    /** DELETE /versioning/agents/:entityId/draft?rev=: discards your draft; 409 when it moved since. */
    'versioning.draftDelete': async (request, params) => {
      const found = versioned(request, params);
      if (found instanceof Response) return found;
      if (!found.editable) return refuse(403, 'VERSION_NOT_EDITABLE');
      const rev = request.query.get('rev')?.trim() || null;
      if (rev && !/^[+-]?\d+$/.test(rev)) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const current = draftOf(store.draft(request.partition, found.agent.graphId));
      if (current && (rev === null || current.rev !== Number(rev))) return refuse(409, 'VERSION_DRAFT_CHANGED');
      store.deleteDraft(request.partition, found.agent.graphId);
      return json(draftResponse(found.agent, null));
    },

    /** GET /versioning/agents/:entityId/versions?before=&limit=: newest first, with your draft. */
    'versioning.versions': async (request, params) => {
      const found = versioned(request, params);
      if (found instanceof Response) return found;
      const before = Number.parseInt(request.query.get('before') ?? '', 10);
      const limit = Math.min(MAX_PAGE, Math.max(1, Number.parseInt(request.query.get('limit') ?? '', 10) || DEFAULT_PAGE));
      const all = versionList(request.partition, found.agent).sort((a, b) => b.version - a.version).filter((v) => Number.isNaN(before) || v.version < before);
      const shown = all.slice(0, limit);
      return json({
        type: VERSIONED_AGENTS,
        entityId: found.agent.graphId,
        publishedVersion: found.agent.version,
        versions: shown.map(summaryOf),
        nextBefore: all.length > limit ? shown[shown.length - 1].version : null,
        draft: found.editable ? (() => { const d = draftOf(store.draft(request.partition, found.agent.graphId)); return d ? draftSummary(d) : null; })() : null,
      });
    },

    /** GET /versioning/agents/:entityId/versions/:version: one version, and the agent as text. */
    'versioning.version': async (request, params) => {
      const found = versioned(request, params);
      if (found instanceof Response) return found;
      const number = Number.parseInt(params.version ?? '', 10);
      if (Number.isNaN(number)) return refuse(400, 'MISSING_PARAMETER', { name: 'version' });
      const version = versionList(request.partition, found.agent).find((v) => v.version === number);
      if (!version) return refuse(404, 'VERSION_NOT_FOUND', { version: String(number) });
      return json({ summary: summaryOf(version), snapshot: version.snapshot, text: renderSpec(specOf(version.snapshot).spec, 'yaml') });
    },

    /** POST /versioning/agents/:entityId/restore {version, rev}: an older version into your draft; commit it to publish it. */
    'versioning.restore': async (request, params) => {
      const found = versioned(request, params);
      if (found instanceof Response) return found;
      if (!found.editable) return refuse(403, 'VERSION_NOT_EDITABLE');
      const body = await bodyOf(request);
      if (!body || typeof body.version !== 'number' || (body.rev !== undefined && body.rev !== null && typeof body.rev !== 'number')) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const version = versionList(request.partition, found.agent).find((v) => v.version === body.version);
      if (!version) return refuse(404, 'VERSION_NOT_FOUND', { version: String(body.version) });
      const current = draftOf(store.draft(request.partition, found.agent.graphId));
      if ((current?.rev ?? null) !== ((body.rev as number | null | undefined) ?? null)) return refuse(409, 'VERSION_DRAFT_CHANGED');
      const saved = saveDraft(request.partition, found.agent.graphId, { baseVersion: found.agent.version, rev: newRev(), snapshot: version.snapshot, restoredFrom: version.version });
      return json(draftResponse(found.agent, saved));
    },

    /** POST /versioning/agents/:entityId/commit {rev, message}: your draft becomes the next version. */
    'versioning.commit': async (request, params) => {
      const found = versioned(request, params);
      if (found instanceof Response) return found;
      if (!found.editable) return refuse(403, 'VERSION_NOT_EDITABLE');
      const body = await bodyOf(request);
      if (!body || typeof body.rev !== 'number' || (body.message !== undefined && body.message !== null && !isString(body.message))) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const draft = draftOf(store.draft(request.partition, found.agent.graphId));
      if (!draft) return refuse(400, 'VERSION_NOTHING_TO_COMMIT', { version: String(found.agent.version) });
      if (draft.rev !== body.rev) return refuse(409, 'VERSION_DRAFT_CHANGED');
      if (draft.baseVersion !== found.agent.version) return refuse(409, 'VERSION_CHANGED_SINCE_DRAFT', { base: String(draft.baseVersion), current: String(found.agent.version) });
      const refused = refusalOf(checkAgent(draft.snapshot));
      if (refused) return refused;
      const author = authorOf(request);
      const message = isString(body.message) && body.message.trim() ? body.message.trim() : null;
      const agent = commit(request.partition, found.agent.graphId, draft.snapshot, { isDefault: found.agent.isDefault, createdAt: found.agent.createdAt, version: found.agent.version + 1 }, {
        reason: draft.restoredFrom !== null ? 'RESTORED' : 'COMMITTED',
        message,
        details: draft.restoredFrom !== null ? { restoredFrom: String(draft.restoredFrom) } : {},
        authorId: author.id,
        authorName: author.name,
      });
      store.deleteDraft(request.partition, found.agent.graphId);
      return json({ version: agent.version });
    },

    /** POST /agents/:graphId/test-runs, or generate with testRun: Try it on a local agent, run by the orchestrator when the app has one. */
    'agents.testRun': async (request, params) => {
      const body = await bodyOf(request);
      if (!body) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const agentId = params.graphId || (isString(body.agentId) ? body.agentId : isString(body.graphId) ? body.graphId : null);
      if (!agentId) return refuse(400, 'MISSING_PARAMETER', { name: 'agentId' });
      const spec = catalog.get(request.partition, agentId);
      if (!spec) return notFound(agentId);
      const prompt = body.prompt && typeof body.prompt === 'object' ? (body.prompt as { prompt?: unknown }).prompt : body.prompt;
      if (!deps.startTestRun) return refuse(501, 'NOT_IMPLEMENTED_LOCALLY');
      return deps.startTestRun(spec, isString(prompt) ? prompt : '', request);
    },
  };
}
