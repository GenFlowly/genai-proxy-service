import { ApiReply, Unreachable, updateRequired } from '../runner/api';
import type { PulledSettings } from '../store/buildStore';
import type { CloudKey } from '../connectors/keys';
import type { Sealed } from '../connectors/sealing';

/** The server's Build sync routes, under the same sign-in as the runner's. */
export const SYNC_PATH = '/api/v1/sync/build';

/** Where a connector's key goes up, sealed, and the cloud's key that seals it (P-UA-41). */
export const TOOL_CREDENTIALS_PATH = '/api/v1/tool-credentials';
export const SEALING_KEY_PATH = '/api/v1/tool-credentials/sealing-key';

/** The server's route that answers without a token, for the reachability probe. */
export const PROBE_PATH = '/health';

/** The server's caps on one push: rows per table, and bytes in all. */
export const MAX_ROWS_PER_TABLE = 500;
export const MAX_PUSH_BYTES = 5 * 1024 * 1024;

/** The server's cap on one pull page. */
export const MAX_PULL_LIMIT = 200;

export interface PushAgent { id: string; updatedAt: string; spec: unknown; format?: string }
export interface PushProject { id: string; name: string; createdAt: string; updatedAt: string }
export interface PushConversation { id: string; title?: string | null; projectId?: string | null; lastReadAt?: string | null; agentId?: string | null; client?: string; createdAt: string; updatedAt: string }
export interface PushPin { id: string; pinnedAt: string | null; updatedAt: string }
export interface PushMessage {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant';
  text: string;
  previousMessageId?: string | null;
  createdAt: string;
  aiConfig?: { aiVendor: string; model: string | null }[];
  activityJson?: string | null;
  /** The instruction the turn ran with (design rule 30): the server translates a Mac id through the push's map. */
  instructionId?: string;
  instructionVersion?: string | null;
}
/**
 * A part or an instruction (design rule 33): the Mac's UUIDv4 until the server has mapped it, then
 * the server's id. An instruction's snapshot is InstructionSnapshot {name, instruction, blocks,
 * frozen}; a part's is {name, text}.
 */
export interface PushItem { id: string; updatedAt: string; name: string; snapshot: unknown }
export interface PushTombstone { table: 'conversations' | 'projects' | 'parts' | 'instructions' | 'connectors' | 'localMcpServers' | 'codingPreferences'; id: string; deletedAt: string }
export interface PushJob { record: Record<string, unknown> & { jobId: string; status: string }; events: { seq: number; [key: string]: unknown }[]; diffChunks?: string[] }

/** A remote connector (contract v1 "Sync additions"): an MCP server's headers and approved tools, or a spec's operations. Never a key. */
export interface PushConnector {
  id: string;
  kind: 'mcp' | 'openapi';
  label: string;
  ref: string;
  credentialRef: string;
  headers?: Record<string, string>;
  tools?: { name: string; description: string; inputSchema?: Record<string, unknown> }[];
  operations?: { name: string; description: string; parameters?: unknown; request?: unknown; responseTransform?: unknown }[];
  updatedAt: string;
}
/** A Mac-run server: how to start it and its secrets' names, never a value. */
export interface PushLocalServer {
  id: string;
  name: string;
  command: string;
  args: string[];
  secretNames: string[];
  tools: { name: string; description: string | null }[];
  toolsReportedAt: string | null;
  updatedAt: string;
}
/** The Mac-run servers this Mac holds every secret of; it replaces what this Mac said before. */
export interface PushMacKeys { deviceId: string; deviceName: string; localMcpServers: string[] }
export interface PushPreference { scope: string; id: string; level: string; mcpServers: { kind: string; id: string }[]; updatedAt: string }

/** One push: every table optional, each under the server's caps. */
export interface PushBody {
  parts?: PushItem[];
  instructions?: PushItem[];
  agents?: PushAgent[];
  projects?: PushProject[];
  conversations?: PushConversation[];
  pins?: PushPin[];
  messages?: PushMessage[];
  tombstones?: PushTombstone[];
  jobs?: PushJob[];
  connectors?: PushConnector[];
  localMcpServers?: PushLocalServer[];
  macKeys?: PushMacKeys[];
  codingPreferences?: PushPreference[];
}

export interface Rejection { table: string; id: string; code: string; params?: Record<string, unknown> }
/** A row the server took with a value of its own: a clock too far ahead, or (instructions) a part block pinned past the part's latest, with the snapshot it kept. */
export interface Clamp { table: string; id: string; updatedAt: string; snapshot?: unknown }

export interface PushReply {
  cursor?: string | null;
  partIds?: Record<string, string>;
  instructionIds?: Record<string, string>;
  agentIds?: Record<string, string>;
  /** A pushed connector's id, to the one the server keeps it under where they differ. */
  connectorIds?: Record<string, string>;
  rejected?: Rejection[];
  clamped?: Clamp[];
}

/** One page of the pull: the rows since the cursor, and where the next page starts. */
export interface PullPage {
  cursor: string | null;
  hasMore: boolean;
  conversations?: unknown[];
  messages?: unknown[];
  projects?: unknown[];
  pins?: unknown[];
  tombstones?: unknown[];
  agents?: unknown[];
  /** The account's parts and instructions, latest version each, with the account's role (and a part's creator), and every part an instruction of it places. */
  parts?: unknown[];
  instructions?: unknown[];
  /** The account's connectors, Mac-run servers and coding preferences whole, when their hash isn't the one this Mac sent. */
  settings?: PulledSettings;
}

/**
 * A connector's key going up (POST /tool-credentials): sealed on this Mac, never the key itself. `addresses`: the only
 * ones the cloud sends it to; `knownSavedAt`: the cloud's key it may take the place of (CloudKey).
 */
export interface SealedCredentialBody { toolType: string; authType: string; sealed: Sealed; addresses?: string[]; knownSavedAt?: CloudKey }

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: 'manual' }) =>
  Promise<{ status: number; text(): Promise<string> }>;

export interface SyncClientOptions {
  apiOrigin: string;
  /** This account's access token, refreshed when about to expire; null when the app isn't signed in to it, or there is none to be had. */
  token: (account: string) => Promise<string | null>;
  /** Sent as the User-Agent: the server reads the app's version from it (userAgent.ts desktopMarker). */
  userAgent: string;
  fetch?: Fetch;
  timeoutMs?: number;
}

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/**
 * The sync engine's calls to our API: a push, a pull page, a probe of the origin, and a connector
 * key's sealed upload with the key that seals it. Each names the account it is for, whose token it
 * goes with and no other's, whoever has signed in since (UA-840). No token
 * answers 401 without a call; a server that can't be reached throws Unreachable; a 426 for this
 * version throws UpdateRequiredError (the same as the runner's).
 */
export class SyncClient {
  private readonly fetchImpl: Fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: SyncClientOptions) {
    this.fetchImpl = options.fetch ?? ((url, init) => fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? 60_000;
  }

  push(body: PushBody, account: string): Promise<ApiReply> {
    return this.call(account, 'POST', SYNC_PATH, JSON.stringify(body));
  }

  /** A page from the cursor; `settingsHash` is the snapshot this Mac has, so the page carries the settings only when they changed. */
  pull(since: string | null, limit: number, settingsHash: string | null, account: string): Promise<ApiReply> {
    const query = new URLSearchParams({ limit: String(Math.min(limit, MAX_PULL_LIMIT)) });
    if (since) query.set('since', since);
    if (settingsHash) query.set('settingsHash', settingsHash);
    return this.call(account, 'GET', `${SYNC_PATH}?${query}`);
  }

  /** The cloud's key for sealing a connector's key (never the facade's `{local: true}`). */
  sealingKey(account: string): Promise<ApiReply> {
    return this.call(account, 'GET', SEALING_KEY_PATH);
  }

  /** Stores a connector's key in the cloud, sealed. */
  storeSealed(body: SealedCredentialBody, account: string): Promise<ApiReply> {
    return this.call(account, 'POST', TOOL_CREDENTIALS_PATH, JSON.stringify(body));
  }

  /** One POST to our API as the account with the desktop marker: a vendor key's sealed save (sync/vendorKeyUpload.ts). */
  post(path: string, body: unknown, account: string): Promise<ApiReply> {
    return this.call(account, 'POST', path, JSON.stringify(body));
  }

  /** Whether our API origin answers at all: any reply short of a server error. */
  async probe(): Promise<boolean> {
    try {
      const response = await this.fetchImpl(`${this.options.apiOrigin}${PROBE_PATH}`, {
        method: 'GET',
        headers: { 'user-agent': this.options.userAgent },
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, 10_000)),
      });
      return response.status < 500;
    } catch {
      return false;
    }
  }

  private async call(account: string, method: string, path: string, body?: string): Promise<ApiReply> {
    const token = await this.options.token(account);
    if (!token) return { status: 401, body: null };
    let response;
    try {
      // The token goes to our API origin and nowhere else: a redirect is never followed (UA-465), and reads as a refusal.
      response = await this.fetchImpl(`${this.options.apiOrigin}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'user-agent': this.options.userAgent },
        ...(body !== undefined && { body }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'manual',
      });
    } catch (error) {
      throw new Unreachable((error as Error).name === 'TimeoutError' ? 'timed out' : 'no connection');
    }
    const text = await response.text().catch(() => '');
    const reply = { status: response.status, body: parseJson(text) };
    const required = updateRequired(reply);
    if (required) throw required;
    return reply;
  }
}
