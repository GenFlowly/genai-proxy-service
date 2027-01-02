import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { HeldConnectors } from '../../src/connectors/held';
import type { ConnectorKeys } from '../../src/connectors/keys';
import type { RemoteOptions } from '../../src/connectors/mcpRemote';
import { newToken } from '../../src/engine/auth';
import type { EngineConnectorAnswer } from '../../src/engine/app';
import { ConnectorDrafts, ConnectorGateway, ConnectorTickets, marker, REFUSED_HEADER, TICKET_HEADER } from '../../src/engine/connectorGateway';
import { VendorGateway } from '../../src/engine/gateway';
import { EngineHost } from '../../src/engine/hostServer';
import { engineRequest, openRequest } from '../../src/engine/unixHttp';
import type { ConnectorAddressGate } from '../../src/runner/mcp-bridge/addressApproval';
import type { EngineConnectors } from '../../src/runner/mcp-bridge/host';
import type { BuildStore } from '../../src/store/buildStore';

/**
 * The engine's side of a coding run's connector call, for the MCP host's tests: what
 * `POST /engine/partitions/{p}/connectors/{id}/call` does in the sidecar (hosts/mac), played in
 * TypeScript over the real connector gateway on a real host socket. An MCP connector: the gateway's
 * check, then a session of the SDK's own client; an API's GET operation rendered with markers as
 * HttpTool renders one. The words are the sidecar's to choose; here a refusal is its code.
 */
export interface GatewaySidecar {
  engine: EngineConnectors;
  /** The connector gateway's log lines. */
  lines: string[];
  close(): Promise<void>;
}

export interface GatewaySidecarDeps {
  store: BuildStore;
  keys: ConnectorKeys;
  held: HeldConnectors;
  /** Read at each call: a test may swap them. */
  addressGate(): Pick<ConnectorAddressGate, 'allow'>;
  remote(): RemoteOptions;
  inUse?(partition: string): boolean;
}

const CATALOG = /^(?:UNSAFE_REQUEST_\w+|TEMPLATE_\w+|CONNECTOR_ADDRESS_\w+|CONNECTOR_KEY_\w+|CONNECTOR_ACCOUNT_NOT_IN_USE|TOOL_KEY_PLACE_NOT_ALLOWED)$/;

const render = (template: unknown, args: Record<string, unknown>, encode: boolean): string => String(template ?? '').replace(/\{\{\s*(args|credential)\.([A-Za-z0-9_]+)\s*\}\}/g, (_m, ns: string, name: string) => {
  if (ns === 'credential') return marker(name);
  const value = args[name] === undefined || args[name] === null ? '' : String(args[name]);
  return encode ? encodeURIComponent(value) : value;
});

export function gatewaySidecar(deps: GatewaySidecarDeps): GatewaySidecar {
  const token = newToken();
  const lines: string[] = [];
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-sidecar-'));
  const socket = path.join(dir, 'host.sock');
  const tickets = new ConnectorTickets();
  const log = (event: string, fields?: object) => void lines.push(`${event} ${JSON.stringify(fields ?? {})}`);
  const vendor = new VendorGateway({ key: async () => null, log });
  const gateway = new ConnectorGateway({
    items: { load: async () => undefined, connector: (partition, id) => deps.store.connector(partition, id) },
    held: deps.held, keys: deps.keys, addressGate: { allow: (...a) => deps.addressGate().allow(...a) }, drafts: new ConnectorDrafts(), tickets,
    get remote() { return deps.remote(); },
    inUse: deps.inUse ?? (() => true), kept: () => undefined, log,
  } as ConstructorParameters<typeof ConnectorGateway>[0]);
  const host = new EngineHost({
    gateway: vendor, connectorGateway: gateway,
    coding: { start: () => ({ status: 400, code: 'INVALID_INPUT' }), get: () => null, events: () => null, ended: () => null, questions: () => [], watch: () => () => undefined, answer: () => false, stop: () => false },
    mcp: { call: async () => null }, runActive: () => undefined, knownPartition: () => true, log,
  });
  let started: Promise<void> | null = null;
  const start = () => (started ??= host.start(socket, token));

  // The engine words a refusal whose code its catalog has (graph_tools/messages.py); any other is a call that got no answer.
  const refusal = (tool: string, code: string): EngineConnectorAnswer => (CATALOG.test(code)
    ? { text: `'${tool}' could not be called: ${code}`, isError: true, code }
    : { text: '', isError: true, code: 'MCP_UNREACHABLE' });

  const mcpCall = async (partition: string, id: string, tool: string, args: Record<string, unknown>, ticket: string, signal: AbortSignal): Promise<EngineConnectorAnswer> => {
    const checked = await engineRequest(socket, token, { method: 'POST', path: `/connector/${encodeURIComponent(id)}/check`, partition, headers: { [TICKET_HEADER]: ticket }, signal });
    if (checked.status !== 200) return refusal(tool, String(checked.headers[REFUSED_HEADER] ?? 'CONNECTOR_UNREACHABLE'));
    let refused: string | null = null;
    const fetch = (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => new Promise((resolve, reject) => {
      const url = new URL(String(input));
      const headers: Record<string, string> = { [TICKET_HEADER]: ticket };
      new Headers(init.headers).forEach((value, name) => { headers[name] = value; });
      const body = typeof init.body === 'string' ? init.body : undefined;
      if (body) headers['content-length'] = String(Buffer.byteLength(body));
      const req = openRequest(socket, token, { method: init.method ?? 'GET', path: url.pathname, partition, headers, signal: init.signal ? AbortSignal.any([init.signal, signal]) : signal }, (res) => {
        if (typeof res.headers[REFUSED_HEADER] === 'string') refused = res.headers[REFUSED_HEADER] as string;
        const out = new Headers();
        for (const [name, value] of Object.entries(res.headers)) for (const one of Array.isArray(value) ? value : [value ?? '']) out.append(name, one);
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            res.on('data', (chunk: Buffer) => controller.enqueue(new Uint8Array(chunk)));
            res.on('end', () => controller.close());
            res.on('error', (error) => controller.error(error));
          },
        });
        resolve(new Response([204, 304].includes(res.statusCode ?? 0) ? null : stream, { status: res.statusCode ?? 502, headers: out }));
      });
      req.on('error', reject);
      req.end(body);
    });
    const client = new Client({ name: 'sidecar', version: '0' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(`http://engine-host/connector/${encodeURIComponent(id)}/mcp`), { fetch }));
      const result = await client.callTool({ name: tool, arguments: args });
      const text = ((result.content ?? []) as { text?: string }[]).map((block) => block.text ?? '').join('\n');
      return { text, isError: result.isError === true, code: null };
    } catch {
      return refused ? refusal(tool, refused) : { text: '', isError: true, code: 'MCP_UNREACHABLE' };
    } finally {
      await client.close().catch(() => undefined);
    }
  };

  const operationCall = async (partition: string, id: string, tool: string, args: Record<string, unknown>, ticket: string, signal: AbortSignal): Promise<EngineConnectorAnswer> => {
    const connector = deps.store.connector(partition, id)!;
    const row = connector.operations.find((op) => (op as { name?: unknown }).name === tool) as { request?: unknown } | undefined;
    const request = (typeof row?.request === 'string' ? JSON.parse(row.request) : row?.request) as { url: string; headers?: Record<string, string>; query?: Record<string, string> };
    const url = new URL(render(request.url, args, true).replace(/^(https:\/\/[^/]+)/, ''), 'https://x');
    const query = new URLSearchParams(url.search);
    for (const [name, template] of Object.entries(request.query ?? {})) query.set(name, render(template, args, false));
    const headers: Record<string, string> = { [TICKET_HEADER]: ticket };
    for (const [name, template] of Object.entries(request.headers ?? {})) headers[name.toLowerCase()] = render(template, args, false);
    const search = query.toString();
    const reply = await engineRequest(socket, token, { method: 'GET', path: `/connector/${encodeURIComponent(id)}/op/${encodeURIComponent(tool)}${url.pathname}${search ? `?${search}` : ''}`, partition, headers, signal });
    if (typeof reply.headers[REFUSED_HEADER] === 'string') return refusal(tool, reply.headers[REFUSED_HEADER] as string);
    const text = reply.body.toString('utf8');
    try {
      return { text: JSON.stringify(JSON.parse(text), null, 2), isError: false, code: null };
    } catch {
      return { text, isError: false, code: null };
    }
  };

  return {
    lines,
    engine: {
      ready: async () => { await start(); return true; },
      tickets,
      call: async (partition, id, tool, args, ticket, signal) => {
        await start();
        const connector = deps.store.connector(partition, id);
        if (!connector) return { text: '', isError: true, code: 'CONNECTOR_NOT_FOUND' };
        return connector.kind === 'mcp' ? mcpCall(partition, id, tool, args, ticket, signal) : operationCall(partition, id, tool, args, ticket, signal);
      },
    },
    close: async () => {
      await host.stop();
      vendor.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}
