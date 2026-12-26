import crypto from 'crypto';
import { holdsPlainSecret } from '../../connectors/credentialHeaders';
import type { BuildStore, LocalMcpServer, LocalMcpTool, NewLocalMcpServer } from '../../store/buildStore';
import type { Handler } from '../types';
import { bodyOf, isString, json, noContent, refuse, stringList } from './replies';

/** The proxy's limits (LocalMcpServerService). */
const MAX_TEXT = 1_000;
const MAX_TOOLS = 500;
const SECRET_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;

/** A server as the proxy serializes it: how to start it and its secrets' names, never a value. */
export function serverOf(server: LocalMcpServer) {
  return {
    id: server.id,
    name: server.name,
    command: server.command,
    args: server.args,
    secretNames: server.secretNames,
    tools: server.tools,
    toolsReportedAt: server.toolsReportedAt,
    macs: server.macs,
    askBeforeAgentUse: server.askBeforeAgentUse,
    createdAt: server.createdAt,
    updatedAt: server.updatedAt,
  };
}

/** The id form the proxy mints (`lms_` and a hex UUID), so a local server's id looks like any other. */
export function newServerId(): string {
  return `lms_${crypto.randomUUID().replace(/-/g, '')}`;
}

/**
 * The saved fields only, validated as the proxy validates them. Anything else in the body (a
 * value typed where a name goes, say) is dropped here and never reaches the store.
 */
function validated(body: Record<string, unknown>): { server: Omit<NewLocalMcpServer, 'id'> } | { refusal: Response } {
  const name = isString(body.name) ? body.name.trim() : '';
  if (name.length < 1 || name.length > 64) return { refusal: refuse(400, 'LOCAL_MCP_SERVER_NAME_INVALID') };
  const command = isString(body.command) ? body.command.trim() : '';
  if (command.length < 1 || command.length > MAX_TEXT) return { refusal: refuse(400, 'LOCAL_MCP_SERVER_COMMAND_INVALID') };
  const args = body.args === undefined ? [] : stringList(body.args);
  if (!args || args.length > 64 || args.some((a) => a.length > MAX_TEXT)) return { refusal: refuse(400, 'LOCAL_MCP_SERVER_ARGS_INVALID') };
  // A key typed as an argument would be kept in the clear and show in the process list, where commands read it (UA-571).
  if (args.some((a) => holdsPlainSecret('', a))) return { refusal: refuse(400, 'LOCAL_MCP_SERVER_ARG_SECRET') };
  const names = body.secretNames === undefined ? [] : stringList(body.secretNames);
  if (!names) return { refusal: refuse(400, 'LOCAL_MCP_SERVER_SECRET_NAME_INVALID') };
  const secretNames = [...new Set(names.map((n) => n.trim()))];
  if (secretNames.length > 32 || secretNames.some((n) => !SECRET_NAME.test(n))) return { refusal: refuse(400, 'LOCAL_MCP_SERVER_SECRET_NAME_INVALID') };
  if (body.askBeforeAgentUse !== undefined && typeof body.askBeforeAgentUse !== 'boolean') return { refusal: refuse(400, 'INVALID_REQUEST_FORMAT') };
  return { server: { name, command, args, secretNames, ...(typeof body.askBeforeAgentUse === 'boolean' && { askBeforeAgentUse: body.askBeforeAgentUse }) } };
}

/**
 * The local MCP server routes (UA-451): the definitions and their tool lists, in the Build store.
 * A server's secret values are the secret store's (runner/secrets.ts); nothing here ever sees one.
 */
export function mcpServerHandlers(store: BuildStore, deps: { forgetApproval?: (serverId: string) => void } = {}): Record<string, Handler> {
  const nameTaken = (partition: string, name: string, except: string | null) =>
    store.localServers(partition).some((s) => s.id !== except && s.name.toLowerCase() === name.toLowerCase());

  return {
    /** GET /local-mcp-servers */
    'mcp.list': async (request) => json({ servers: store.localServers(request.partition).map(serverOf) }),

    /** POST /local-mcp-servers {name, command, args, secretNames, askBeforeAgentUse?} → 201 */
    'mcp.create': async (request) => {
      const body = await bodyOf(request);
      if (!body) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const checked = validated(body);
      if ('refusal' in checked) return checked.refusal;
      if (nameTaken(request.partition, checked.server.name, null)) return refuse(409, 'LOCAL_MCP_SERVER_NAME_TAKEN', { name: checked.server.name });
      return json(serverOf(store.createLocalServer(request.partition, { id: newServerId(), ...checked.server })), 201);
    },

    /** GET /local-mcp-servers/:serverId */
    'mcp.get': async (request, params) => {
      const server = store.localServer(request.partition, params.serverId);
      return server ? json(serverOf(server)) : refuse(404, 'LOCAL_MCP_SERVER_NOT_FOUND', { id: params.serverId });
    },

    /** PUT /local-mcp-servers/:serverId: a changed command or arguments forgets the tools until a run reports them again. */
    'mcp.update': async (request, params) => {
      if (!store.localServer(request.partition, params.serverId)) return refuse(404, 'LOCAL_MCP_SERVER_NOT_FOUND', { id: params.serverId });
      const body = await bodyOf(request);
      if (!body) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const checked = validated(body);
      if ('refusal' in checked) return checked.refusal;
      if (nameTaken(request.partition, checked.server.name, params.serverId)) return refuse(409, 'LOCAL_MCP_SERVER_NAME_TAKEN', { name: checked.server.name });
      const server = store.updateLocalServer(request.partition, params.serverId, checked.server);
      return server ? json(serverOf(server)) : refuse(404, 'LOCAL_MCP_SERVER_NOT_FOUND', { id: params.serverId });
    },

    /** DELETE /local-mcp-servers/:serverId → 204; every preference that allowed it forgets it. */
    'mcp.delete': async (request, params) => {
      if (!store.deleteLocalServer(request.partition, params.serverId)) return refuse(404, 'LOCAL_MCP_SERVER_NOT_FOUND', { id: params.serverId });
      deps.forgetApproval?.(params.serverId);
      return noContent();
    },

    /** PUT /local-mcp-servers/:serverId/tools {tools: [{name, description?}]} */
    'mcp.setTools': async (request, params) => {
      const body = await bodyOf(request);
      const tools = body && Array.isArray(body.tools) ? (body.tools as unknown[]) : null;
      if (!tools) return refuse(400, 'INVALID_REQUEST_FORMAT');
      const clean: LocalMcpTool[] = [];
      for (const tool of tools) {
        const t = tool as { name?: unknown; description?: unknown };
        if (!t || !isString(t.name) || !t.name.trim() || t.name.length > 200) return refuse(400, 'LOCAL_MCP_SERVER_TOOLS_INVALID');
        clean.push({ name: t.name.trim(), description: isString(t.description) ? t.description.slice(0, 2_000) : null });
      }
      if (clean.length > MAX_TOOLS) return refuse(400, 'LOCAL_MCP_SERVER_TOOLS_INVALID');
      const server = store.setLocalServerTools(request.partition, params.serverId, clean);
      return server ? json(serverOf(server)) : refuse(404, 'LOCAL_MCP_SERVER_NOT_FOUND', { id: params.serverId });
    },
  };
}
