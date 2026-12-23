import type { BuildStore } from '../../store/buildStore';
import type { Handler } from '../types';
import { AgentCatalog, agentHandlers, loadBundledAgents } from './agents';
import { conversationHandlers } from './conversations';
import { emptyHandlers } from './empties';
import { mcpServerHandlers } from './mcpServers';
import { preferenceHandlers } from './preferences';
import { projectHandlers } from './projects';

export interface HandlerOptions {
  /** Where the bundled agents' JSON files are; the app's resources by default. */
  bundledAgentsDir?: string;
}

/**
 * Every local handler, by name, for the facade's route table to register in one call. The names
 * are `<area>.<action>`: conversations, projects, preferences, mcp, agents and empties.
 */
export function buildHandlers(store: BuildStore, options: HandlerOptions = {}): Record<string, Handler> {
  const catalog = new AgentCatalog(store, loadBundledAgents(options.bundledAgentsDir));
  return {
    ...conversationHandlers(store),
    ...projectHandlers(store),
    ...preferenceHandlers(store, (partition, id) => catalog.name(partition, id)),
    ...mcpServerHandlers(store),
    ...agentHandlers(catalog),
    ...emptyHandlers(),
  };
}

export { AgentCatalog, loadBundledAgents } from './agents';
export { conversationHandlers } from './conversations';
export { emptyHandlers } from './empties';
export { mcpServerHandlers } from './mcpServers';
export { preferenceHandlers } from './preferences';
export { projectHandlers } from './projects';
