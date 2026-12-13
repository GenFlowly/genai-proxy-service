/** The runner's calls to our API (genai-proxy-server, /api/v1/desktop), with the window's token. */

export interface AdapterInfo {
  id: string;
  installed: boolean;
  version?: string;
  signedIn?: boolean;
}

export interface ApiReply {
  status: number;
  body: unknown;
}

/** The server couldn't be reached at all: no answer, or no answer in time. */
export class Unreachable extends Error {}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) =>
  Promise<{ status: number; text(): Promise<string> }>;

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

export class RunnerApi {
  constructor(
    private readonly apiOrigin: string,
    private readonly token: () => string | null,
    private readonly fetchImpl: Fetch = fetch,
    private readonly timeoutMs = 20_000,
  ) {}

  register(runnerId: string, body: { deviceName: string; appVersion: string; adapters: AdapterInfo[] }): Promise<ApiReply> {
    return this.call('POST', '/api/v1/desktop/runners', { runnerId, ...body });
  }

  heartbeat(runnerId: string, body: { adapters: AdapterInfo[]; jobId?: string | null }): Promise<ApiReply> {
    return this.call('POST', `${this.runner(runnerId)}/heartbeat`, body);
  }

  /** The runner's next job, waiting up to `waitSec` for one: 200 with the job, or 204. */
  nextJob(runnerId: string, waitSec: number): Promise<ApiReply> {
    return this.call('GET', `${this.runner(runnerId)}/jobs/next?wait=${waitSec}`, undefined, (waitSec + 15) * 1000);
  }

  /** A numbered batch of the job's events: 200 {lastSeq}, or 409 with the sequence number to resend from. */
  sendEvents(runnerId: string, jobId: string, events: object[]): Promise<ApiReply> {
    return this.call('POST', `${this.runner(runnerId)}/jobs/${encodeURIComponent(jobId)}/events`, { events });
  }

  /** Just before the CLI starts: where it runs and how it was approved, for the job's audit record. */
  startJob(runnerId: string, jobId: string, start: object): Promise<ApiReply> {
    return this.call('POST', `${this.runner(runnerId)}/jobs/${encodeURIComponent(jobId)}/start`, start);
  }

  finish(runnerId: string, jobId: string, result: object): Promise<ApiReply> {
    return this.call('POST', `${this.runner(runnerId)}/jobs/${encodeURIComponent(jobId)}/finish`, { result });
  }

  fail(runnerId: string, jobId: string, code: string, params: Record<string, string>): Promise<ApiReply> {
    return this.call('POST', `${this.runner(runnerId)}/jobs/${encodeURIComponent(jobId)}/fail`, { code, params });
  }

  /** Saves a permission level in our app, for a chat, a project or an agent. */
  /** Saves a preference's level, and its allowed MCP servers when given (else the saved ones stay). */
  savePreference(scope: 'chat' | 'project' | 'agent', id: string, level: string, mcpServers?: { kind: string; id: string }[]): Promise<ApiReply> {
    return this.call('PUT', `/api/v1/coding-preferences/${scope}/${encodeURIComponent(id)}`, { level, ...(mcpServers && { mcpServers }) });
  }

  /** The account's connectors (Settings → Connectors): {connectors: [{id, kind, label, …}]}. */
  listConnectors(): Promise<ApiReply> {
    return this.call('GET', '/api/v1/connectors', undefined);
  }

  /** The account's local MCP servers: {servers: [{id, name, command, args, secretNames, tools}]}. */
  listLocalServers(): Promise<ApiReply> {
    return this.call('GET', '/api/v1/local-mcp-servers', undefined);
  }

  /** The account's coding preferences: {preferences: [{scope, id, level, setAt, name?}]}. */
  listPreferences(): Promise<ApiReply> {
    return this.call('GET', '/api/v1/coding-preferences', undefined);
  }

  /** The tools of the connectors a running job may use: {tools: [{connector, server, name, description, inputSchema}], unavailable}. */
  mcpTools(runnerId: string, jobId: string): Promise<ApiReply> {
    return this.call('GET', `${this.runner(runnerId)}/jobs/${encodeURIComponent(jobId)}/mcp/tools`, undefined);
  }

  /** One connector call for a running job, made by our server with the stored key. Waits up to two and a half minutes. */
  mcpCall(runnerId: string, jobId: string, call: { connector: string; tool: string; arguments: Record<string, unknown> }): Promise<ApiReply> {
    return this.call('POST', `${this.runner(runnerId)}/jobs/${encodeURIComponent(jobId)}/mcp/call`, call, 150_000);
  }

  /** The tools a local MCP server offers, the first time this Mac started it, for Settings → Connectors. */
  reportLocalTools(serverId: string, tools: { name: string; description?: string }[]): Promise<ApiReply> {
    return this.call('PUT', `/api/v1/local-mcp-servers/${encodeURIComponent(serverId)}/tools`, { tools });
  }

  /** Clears a preference, so the next run in that chat, project or agent asks again. */
  clearPreference(scope: 'chat' | 'project' | 'agent', id: string): Promise<ApiReply> {
    return this.call('DELETE', `/api/v1/coding-preferences/${scope}/${encodeURIComponent(id)}`, undefined);
  }

  private runner(runnerId: string): string {
    return `/api/v1/desktop/runners/${encodeURIComponent(runnerId)}`;
  }

  private async call(method: string, path: string, body: object | undefined, timeoutMs = this.timeoutMs): Promise<ApiReply> {
    const token = this.token();
    if (!token) return { status: 401, body: null };
    let response;
    try {
      response = await this.fetchImpl(`${this.apiOrigin}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new Unreachable((error as Error).name === 'TimeoutError' ? 'timed out' : 'no connection');
    }
    const text = await response.text().catch(() => '');
    return { status: response.status, body: parseJson(text) };
  }
}
