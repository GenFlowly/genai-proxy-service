import type { BuildStore } from '../../store/buildStore';
import type { Handler } from '../types';
import { AgentCatalog, agentHandlers, loadBundledAgents } from './agents';
import { StartTestRun, agentsEditHandlers } from './agentsEdit';
import { conversationHandlers } from './conversations';
import { emptyHandlers } from './empties';
import { mcpServerHandlers } from './mcpServers';
import { preferenceHandlers } from './preferences';
import { projectHandlers } from './projects';

export interface HandlerOptions {
  /** Where the bundled agents' JSON files are; the app's resources by default. */
  bundledAgentsDir?: string;
  /** Runs Try it on a local agent (the orchestrator's); without it, Try it answers 501 NOT_IMPLEMENTED_LOCALLY. */
  startTestRun?: StartTestRun;
}

/**
 * Every local handler, by name, for the facade's route table to register in one call. The names
 * are `<area>.<action>`: conversations, projects, preferences, mcp, agents, versioning and empties.
 */
export function buildHandlers(store: BuildStore, options: HandlerOptions = {}): Record<string, Handler> {
  const catalog = new AgentCatalog(store, loadBundledAgents(options.bundledAgentsDir));
  return {
    ...conversationHandlers(store),
    ...projectHandlers(store),
    ...preferenceHandlers(store, (partition, id) => catalog.name(partition, id)),
    ...mcpServerHandlers(store),
    ...agentHandlers(catalog),
    ...agentsEditHandlers(store, { catalog, startTestRun: options.startTestRun }),
    ...emptyHandlers(),
  };
}

export { AgentCatalog, loadBundledAgents } from './agents';
export { agentsEditHandlers } from './agentsEdit';
export type { AgentsEditDeps, StartTestRun } from './agentsEdit';
export { conversationHandlers } from './conversations';
export { emptyHandlers } from './empties';
export { mcpServerHandlers } from './mcpServers';
export { preferenceHandlers } from './preferences';
export { projectHandlers } from './projects';
