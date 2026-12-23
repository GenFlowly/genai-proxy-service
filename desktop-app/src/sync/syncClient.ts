import { ApiReply, Unreachable, updateRequired } from '../runner/api';

/** The server's Build sync routes, under the same sign-in as the runner's. */
export const SYNC_PATH = '/api/v1/sync/build';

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
}
export interface PushTombstone { table: 'conversations' | 'projects'; id: string; deletedAt: string }
export interface PushJob { record: Record<string, unknown> & { jobId: string; status: string }; events: { seq: number; [key: string]: unknown }[]; diffChunks?: string[] }

/** One push: every table optional, each under the server's caps. */
export interface PushBody {
  agents?: PushAgent[];
  projects?: PushProject[];
  conversations?: PushConversation[];
  pins?: PushPin[];
  messages?: PushMessage[];
  tombstones?: PushTombstone[];
  jobs?: PushJob[];
}

export interface Rejection { table: string; id: string; code: string; params?: Record<string, unknown> }
export interface Clamp { table: string; id: string; updatedAt: string }

export interface PushReply {
  cursor?: string | null;
  agentIds?: Record<string, string>;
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
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal; redirect?: 'manual' }) =>
  Promise<{ status: number; text(): Promise<string> }>;

export interface SyncClientOptions {
  apiOrigin: string;
  /** The account's access token, refreshed when about to expire; null when there is none to be had. */
  token: () => Promise<string | null>;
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
 * The sync engine's calls to our API: a push, a pull page, and a probe of the origin. No token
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

  push(body: PushBody): Promise<ApiReply> {
    return this.call('POST', SYNC_PATH, JSON.stringify(body));
  }

  pull(since: string | null, limit = MAX_PULL_LIMIT): Promise<ApiReply> {
    const query = new URLSearchParams({ limit: String(Math.min(limit, MAX_PULL_LIMIT)) });
    if (since) query.set('since', since);
    return this.call('GET', `${SYNC_PATH}?${query}`);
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

  private async call(method: string, path: string, body?: string): Promise<ApiReply> {
    const token = await this.options.token();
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
