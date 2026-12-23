import type { BuildStore } from '../../store/buildStore';
import type { Handler } from '../types';
import { AgentCatalog, agentHandlers, loadBundledAgents } from './agents';
import { StartTestRun, agentsEditHandlers } from './agentsEdit';
import { ActiveRun, conversationHandlers } from './conversations';
import { emptyHandlers } from './empties';
import { instructionHandlers } from './instructions';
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
}

/**
 * Every local handler, by name, for the facade's route table to register in one call. The names
 * are `<area>.<action>`: conversations, projects, preferences, mcp, agents, versioning, instructions and empties.
 */
export function buildHandlers(store: BuildStore, options: HandlerOptions = {}): Record<string, Handler> {
  const catalog = options.catalog ?? new AgentCatalog(store, loadBundledAgents(options.bundledAgentsDir));
  return {
    ...conversationHandlers(store, { activeRun: options.activeRun }),
    ...projectHandlers(store),
    ...preferenceHandlers(store, (partition, id) => catalog.name(partition, id)),
    ...mcpServerHandlers(store),
    ...agentHandlers(catalog),
    ...agentsEditHandlers(store, { catalog, startTestRun: options.startTestRun }),
    ...instructionHandlers(store),
    ...emptyHandlers(),
  };
}

export { AgentCatalog, loadBundledAgents } from './agents';
export { agentsEditHandlers } from './agentsEdit';
export type { AgentsEditDeps, StartTestRun } from './agentsEdit';
export { conversationHandlers } from './conversations';
export type { ActiveRun, ConversationHandlerOptions } from './conversations';
export { emptyHandlers } from './empties';
export { fetchInstruction, instructionHandlers, pickInstruction } from './instructions';
export type { PickedInstruction } from './instructions';
export { mcpServerHandlers } from './mcpServers';
export { preferenceHandlers } from './preferences';
export { projectHandlers } from './projects';
export { searchHandlers } from './search';
export type { LocalSearch, SearchResultItem } from './search';
