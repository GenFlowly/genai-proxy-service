import type { BuildStore } from '../../store/buildStore';
import type { Handler } from '../types';
import { AgentCatalog, agentHandlers, loadBundledAgents } from './agents';
import { StartTestRun, agentsEditHandlers } from './agentsEdit';
import { ConnectorHandlerDeps, connectorHandlers } from './connectors';
import { ActiveRun, conversationHandlers } from './conversations';
import { emptyHandlers } from './empties';
import { instructionHandlers } from './instructions';
import { Items, VERSIONED_INSTRUCTIONS, VERSIONED_PARTS } from './items';
import { itemVersioningHandlers } from './itemVersioning';
import { partHandlers } from './parts';
import { mcpServerHandlers } from './mcpServers';
import { preferenceHandlers } from './preferences';
import { projectHandlers } from './projects';

export interface HandlerOptions {
  /** Where the bundled agents' JSON files are; the app's resources by default. */
  bundledAgentsDir?: string;
  /** The catalog to answer from, when the app already has one (the orchestrator's); else one is made over the store. */
  catalog?: AgentCatalog;
  /** Runs Try it on a local agent (the orchestrator's); without it, Try it answers 501 NOT_IMPLEMENTED_LOCALLY. */
  startTestRun?: StartTestRun;
  /** The run the Mac is in the middle of for a conversation (the orchestrator's), for a history read mid-run. */
  activeRun?: (conversationId: string) => ActiveRun | null;
  /** What the connector routes need of the app: this Mac, the vault, our API; without them, keys are held in memory only. */
  connectors?: ConnectorHandlerDeps;
}

/**
 * Every local handler, by name, for the facade's route table to register in one call. The names
 * are `<area>.<action>`: conversations, projects, preferences, mcp, connectors, credentials (tool credentials), agents, versioning,
 * instructions, parts and empties.
 */
export function buildHandlers(store: BuildStore, options: HandlerOptions = {}): Record<string, Handler> {
  const catalog = options.catalog ?? new AgentCatalog(store, loadBundledAgents(options.bundledAgentsDir));
  const items = new Items(store);
  return {
    ...conversationHandlers(store, { activeRun: options.activeRun }),
    ...projectHandlers(store),
    ...preferenceHandlers(store, (partition, id) => catalog.name(partition, id)),
    ...mcpServerHandlers(store),
    ...connectorHandlers(store, options.connectors),
    ...agentHandlers(catalog),
    ...versioningByType(agentsEditHandlers(store, { catalog, startTestRun: options.startTestRun }), itemVersioningHandlers(items)),
    ...instructionHandlers(store, items),
    ...partHandlers(store, items),
    ...emptyHandlers(),
  };
}

/**
 * The versioning routes (`/versioning/:type/...`) for every kind kept here: an instruction's or a
 * part's go to their handlers, every other type to the agents' (which refuse a kind this Mac
 * doesn't keep, since it needs the account).
 */
function versioningByType(agents: Record<string, Handler>, items: Record<string, Handler>): Record<string, Handler> {
  const out: Record<string, Handler> = { ...agents };
  for (const [name, handler] of Object.entries(items)) {
    const agentsHandler = agents[name];
    out[name] = (request, params) => (params.type === VERSIONED_INSTRUCTIONS || params.type === VERSIONED_PARTS ? handler : agentsHandler)(request, params);
  }
  return out;
}

export { AgentCatalog, loadBundledAgents } from './agents';
export { agentsEditHandlers } from './agentsEdit';
export type { AgentsEditDeps, StartTestRun } from './agentsEdit';
export { connectorHandlers } from './connectors';
export type { ConnectorHandlerDeps } from './connectors';
export { conversationHandlers } from './conversations';
export type { ActiveRun, ConversationHandlerOptions } from './conversations';
export { emptyHandlers } from './empties';
export { itemVersioningHandlers } from './itemVersioning';
export { Items } from './items';
export { partHandlers } from './parts';
export { fetchInstruction, instructionHandlers, pickInstruction } from './instructions';
export type { PickedInstruction } from './instructions';
export { mcpServerHandlers } from './mcpServers';
export { preferenceHandlers } from './preferences';
export { projectHandlers } from './projects';
export { searchHandlers } from './search';
export type { LocalSearch, SearchResultItem } from './search';
