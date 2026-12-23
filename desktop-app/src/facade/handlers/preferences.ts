import type { BuildStore, CodingPreference, CodingScope, McpServerRef, Partition } from '../../store/buildStore';
import type { Handler } from '../types';
import { bodyOf, isString, json, noContent, refuse } from './replies';

export const CODING_SCOPES: CodingScope[] = ['chat', 'project', 'agent'];
export const CODING_LEVELS = ['read', 'edit', 'edit_and_run'];

/** Names an agent for a preference's `name`; null when the partition has none by that id. */
export type AgentNamer = (partition: Partition, agentId: string) => string | null;

const isScope = (value: string): value is CodingScope => (CODING_SCOPES as string[]).includes(value);

/**
 * The coding preference routes (UA-451), answered from the Build store the way
 * CodingPreferenceService does: list, get, save (the servers kept when none are sent) and clear.
 * A preference names the partition's own chats, projects and agents, and its own local servers;
 * a connector can only be checked by the server, so its reference is kept as sent.
 */
export function preferenceHandlers(store: BuildStore, agentName: AgentNamer): Record<string, Handler> {
  const nameOf = (partition: Partition, preference: CodingPreference): string | null => {
    switch (preference.scope) {
      case 'chat': return store.conversation(partition, preference.id)?.title ?? null;
      case 'project': return store.project(partition, preference.id)?.name ?? null;
      case 'agent': return agentName(partition, preference.id);
    }
  };
  const serialize = (partition: Partition, preference: CodingPreference) => ({
    scope: preference.scope,
    id: preference.id,
    level: preference.level,
    setBy: preference.setBy,
    setAt: preference.setAt,
    name: nameOf(partition, preference),
    mcpServers: preference.mcpServers,
  });

  return {
    /** GET /coding-preferences */
    'preferences.list': async (request) => json({ preferences: store.preferences(request.partition).map((p) => serialize(request.partition, p)) }),

    /** GET /coding-preferences/:scope/:id */
    'preferences.get': async (request, params) => {
      const { scope, id } = params;
      if (!isScope(scope)) return refuse(400, 'CODING_PREFERENCE_SCOPE_INVALID', { scope });
      const preference = store.preference(request.partition, scope, id);
      return preference ? json(serialize(request.partition, preference)) : refuse(404, 'CODING_PREFERENCE_NOT_FOUND', { scope });
    },

    /** PUT /coding-preferences/:scope/:id {level, mcpServers?} */
    'preferences.save': async (request, params) => {
      const { scope, id } = params;
      if (!isScope(scope)) return refuse(400, 'CODING_PREFERENCE_SCOPE_INVALID', { scope });
      const body = await bodyOf(request);
      if (!body || !isString(body.level)) return refuse(400, 'INVALID_REQUEST_FORMAT');
      if (!CODING_LEVELS.includes(body.level)) return refuse(400, 'CODING_PREFERENCE_LEVEL_INVALID', { level: body.level });
      const target = targetName(store, agentName, request.partition, scope, id);
      if ('refusal' in target) return target.refusal;
      let servers: McpServerRef[] | null = null;
      if (body.mcpServers !== undefined && body.mcpServers !== null) {
        if (!Array.isArray(body.mcpServers)) return refuse(400, 'INVALID_REQUEST_FORMAT');
        const checked = checkServers(store, request.partition, body.mcpServers);
        if ('refusal' in checked) return checked.refusal;
        servers = checked.servers;
      }
      const saved = store.savePreference(request.partition, { scope, id, level: body.level, mcpServers: servers, setBy: request.partition });
      return json({ ...serialize(request.partition, saved), name: target.name });
    },

    /** DELETE /coding-preferences/:scope/:id */
    'preferences.clear': async (request, params) => {
      const { scope, id } = params;
      if (!isScope(scope)) return refuse(400, 'CODING_PREFERENCE_SCOPE_INVALID', { scope });
      return store.clearPreference(request.partition, scope, id) ? noContent() : refuse(404, 'CODING_PREFERENCE_NOT_FOUND', { scope });
    },
  };
}

/** The target's name, or the proxy's 404 when the partition has no such chat, project or agent. */
function targetName(store: BuildStore, agentName: AgentNamer, partition: Partition, scope: CodingScope, id: string): { name: string | null } | { refusal: Response } {
  switch (scope) {
    case 'chat': {
      const conversation = store.conversation(partition, id);
      return conversation ? { name: conversation.title } : { refusal: refuse(404, 'CONVERSATION_NOT_FOUND') };
    }
    case 'project': {
      const project = store.project(partition, id);
      return project ? { name: project.name } : { refusal: refuse(404, 'PROJECT_NOT_FOUND') };
    }
    case 'agent': {
      const name = agentName(partition, id);
      return name === null ? { refusal: refuse(404, 'AGENT_GRAPH_NOT_FOUND', { graphId: id }) } : { name };
    }
  }
}

/** The servers, distinct, each a connector reference or one of the partition's local servers (CodingPreferenceService.requireServers). */
function checkServers(store: BuildStore, partition: Partition, values: unknown[]): { servers: McpServerRef[] } | { refusal: Response } {
  const servers: McpServerRef[] = [];
  for (const value of values) {
    const ref = value as { kind?: unknown; id?: unknown };
    if (!ref || !isString(ref.kind) || !isString(ref.id)) return { refusal: refuse(400, 'INVALID_REQUEST_FORMAT') };
    if (ref.kind !== 'connector' && ref.kind !== 'local') return { refusal: refuse(400, 'CODING_MCP_SERVER_KIND_INVALID', { kind: ref.kind }) };
    if (ref.kind === 'local' && !store.localServer(partition, ref.id)) return { refusal: refuse(404, 'CODING_MCP_SERVER_NOT_FOUND', { id: ref.id }) };
    if (!servers.some((s) => s.kind === ref.kind && s.id === ref.id)) servers.push({ kind: ref.kind, id: ref.id });
  }
  return { servers };
}
