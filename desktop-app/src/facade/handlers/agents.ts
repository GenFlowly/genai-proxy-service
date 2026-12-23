import fs from 'fs';
import path from 'path';
import type { BuildStore, Partition } from '../../store/buildStore';
import type { Handler } from '../types';
import { json, refuse } from './replies';

/** The step that runs a coding CLI on this Mac; an agent with one is a Code agent. */
export const CODING_AGENT_NODE_TYPE = 'CODING_AGENT';

/** The id prefix of the agents that ship with the app. */
export const BUNDLED_PREFIX = 'bundled:';

/** An agent as the proxy's AgentResponse serializes it. */
export interface AgentSpec {
  graphId: string;
  name: string;
  isDefault: boolean;
  entryPoint: string;
  maxIterations: number;
  edges: string;
  nodes: { nodeId: string; nodeType: string; name: string; config: string; instructionName?: string | null }[];
  layout?: string | null;
  inputName?: string | null;
  isSystem?: boolean;
  requestType?: string | null;
  category?: string;
  createdAt?: string | null;
  updatedAt?: string | null;
  version?: number;
  usageCount?: number;
  lastUsedAt?: string | null;
  isTemplate?: boolean;
}

/** Where the bundled agents are: beside the sources in development, in the app's resources when packaged. */
export const DEFAULT_BUNDLED_AGENTS_DIR = path.resolve(__dirname, '..', '..', '..', 'resources', 'agents');

export const hasCodingStep = (agent: Pick<AgentSpec, 'nodes'>): boolean => agent.nodes.some((n) => n.nodeType === CODING_AGENT_NODE_TYPE);

/** Whether a value is an agent the page can show: the AgentResponse fields it reads, each of its type. */
export function isAgentSpec(value: unknown): value is AgentSpec {
  const a = value as AgentSpec;
  return !!a && typeof a === 'object'
    && typeof a.graphId === 'string' && a.graphId.length > 0
    && typeof a.name === 'string' && a.name.length > 0
    && typeof a.isDefault === 'boolean'
    && typeof a.entryPoint === 'string'
    && typeof a.maxIterations === 'number'
    && typeof a.edges === 'string'
    && Array.isArray(a.nodes) && a.nodes.length > 0
    && a.nodes.every((n) => n && typeof n.nodeId === 'string' && typeof n.nodeType === 'string' && typeof n.name === 'string' && typeof n.config === 'string')
    && a.nodes.some((n) => n.nodeId === a.entryPoint);
}

/** An agent with every AgentResponse field present, the category CODE whenever it has a coding step (the server's rule). */
export function normalizeAgent(agent: AgentSpec): Required<AgentSpec> {
  return {
    graphId: agent.graphId,
    name: agent.name,
    isDefault: agent.isDefault,
    entryPoint: agent.entryPoint,
    maxIterations: agent.maxIterations,
    edges: agent.edges,
    nodes: agent.nodes.map((n) => ({ nodeId: n.nodeId, nodeType: n.nodeType, name: n.name, config: n.config, instructionName: n.instructionName ?? null })),
    layout: agent.layout ?? null,
    inputName: agent.inputName ?? null,
    isSystem: agent.isSystem ?? false,
    requestType: agent.requestType ?? null,
    category: hasCodingStep(agent) ? 'CODE' : (agent.category ?? 'CONVERSATION'),
    createdAt: agent.createdAt ?? null,
    updatedAt: agent.updatedAt ?? null,
    version: agent.version ?? 1,
    usageCount: agent.usageCount ?? 0,
    lastUsedAt: agent.lastUsedAt ?? null,
    isTemplate: agent.isTemplate ?? false,
  };
}

/**
 * The agents that ship with the app, one per CLI, read from `resources/agents/*.json` once. A file
 * that isn't an agent, or whose id doesn't start with `bundled:`, is refused loudly: the bundle is
 * ours, so a bad one is a build error, not a runtime surprise.
 */
export function loadBundledAgents(dir = DEFAULT_BUNDLED_AGENTS_DIR): Required<AgentSpec>[] {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
  return files.map((file) => {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    if (!isAgentSpec(parsed)) throw new Error(`${file} is not an agent`);
    if (!parsed.graphId.startsWith(BUNDLED_PREFIX)) throw new Error(`${file}: a bundled agent's id starts with ${BUNDLED_PREFIX}`);
    if (!hasCodingStep(parsed)) throw new Error(`${file}: a bundled agent has a Coding agent step`);
    return normalizeAgent(parsed);
  });
}

/**
 * The Code agents a host identity sees (UA-451, design rule 17): the bundled defaults first,
 * then the local Code agents made on this Mac, then the account's agents cached by sync.
 */
export class AgentCatalog {
  constructor(private readonly store: BuildStore, private readonly bundled: Required<AgentSpec>[]) {}

  list(partition: Partition): Required<AgentSpec>[] {
    const stored = this.store.agents(partition).map((a) => a.spec).filter(isAgentSpec).map(normalizeAgent);
    return [...this.bundled, ...stored];
  }

  get(partition: Partition, graphId: string): Required<AgentSpec> | null {
    const bundled = this.bundled.find((a) => a.graphId === graphId);
    if (bundled) return bundled;
    const stored = this.store.agent(partition, graphId)?.spec;
    return isAgentSpec(stored) ? normalizeAgent(stored) : null;
  }

  name(partition: Partition, graphId: string): string | null {
    return this.get(partition, graphId)?.name ?? null;
  }
}

/** GET /agents (optionally `?category=code`) and GET /agents/:graphId. */
export function agentHandlers(catalog: AgentCatalog): Record<string, Handler> {
  return {
    'agents.list': async (request) => {
      const category = request.query.get('category')?.trim().toUpperCase() ?? null;
      const agents = catalog.list(request.partition).filter((a) => !category || a.category === category);
      return json({ agents });
    },
    'agents.get': async (request, params) => {
      const agent = catalog.get(request.partition, params.graphId);
      return agent ? json(agent) : refuse(404, 'AGENT_GRAPH_NOT_FOUND', { graphId: params.graphId });
    },
  };
}
