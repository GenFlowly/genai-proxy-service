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

const VERSION = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/;

/**
 * The server refuses this version of the app (426 Upgrade Required, DESKTOP_UPDATE_REQUIRED): it
 * needs `minimumVersion` or later. `currentRelease` is the release to update to, when it says.
 */
export class UpdateRequiredError extends Error {
  constructor(readonly minimumVersion: string, readonly currentRelease: string | null) {
    super('update required');
  }
}

/** The reply's update-required answer, or null when it isn't one. */
export function updateRequired(reply: ApiReply): UpdateRequiredError | null {
  if (reply.status !== 426) return null;
  const body = reply.body as { code?: unknown; params?: { minimumVersion?: unknown; currentRelease?: unknown } } | null;
  if (body?.code !== 'DESKTOP_UPDATE_REQUIRED') return null;
  const { minimumVersion, currentRelease } = body.params ?? {};
  if (typeof minimumVersion !== 'string' || !VERSION.test(minimumVersion)) return null;
  return new UpdateRequiredError(minimumVersion, typeof currentRelease === 'string' && VERSION.test(currentRelease) ? currentRelease : null);
}

type Fetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal }) =>
  Promise<{ status: number; text(): Promise<string> }>;

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

export interface RunnerApiOptions {
  /** Sent as the User-Agent: the server reads the app's version and the runner from it (userAgent.ts desktopMarker). */
  userAgent?: string;
  fetch?: Fetch;
  timeoutMs?: number;
}

export class RunnerApi {
  private readonly fetchImpl: Fetch;
  private readonly timeoutMs: number;
  private readonly userAgent: string | undefined;
  private readonly updateListeners: ((required: UpdateRequiredError) => void)[] = [];

  constructor(
    private readonly apiOrigin: string,
    private readonly token: () => string | null,
    options: RunnerApiOptions = {},
  ) {
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs ?? 20_000;
    this.userAgent = options.userAgent;
  }

  /** Hears every call the server refused because this version is too old; the call then throws UpdateRequiredError. */
  onUpdateRequired(listener: (required: UpdateRequiredError) => void): void {
    this.updateListeners.push(listener);
  }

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

  /** The tools of the connectors a running job may use: {tools: [{connector, server, name, description, inputSchema}], unavailable}. */
  mcpTools(runnerId: string, jobId: string): Promise<ApiReply> {
    return this.call('GET', `${this.runner(runnerId)}/jobs/${encodeURIComponent(jobId)}/mcp/tools`, undefined);
  }

  /** One connector call for a running job, made by our server with the stored key. Waits up to two and a half minutes. */
  mcpCall(runnerId: string, jobId: string, call: { connector: string; tool: string; arguments: Record<string, unknown> }): Promise<ApiReply> {
    return this.call('POST', `${this.runner(runnerId)}/jobs/${encodeURIComponent(jobId)}/mcp/call`, call, 150_000);
  }

  /** A running job's question to the person (UA-480): 200 {questionId, requestId}, 404 or 409. */
  askQuestion(runnerId: string, jobId: string, request: object): Promise<ApiReply> {
    return this.call('POST', `${this.runner(runnerId)}/jobs/${encodeURIComponent(jobId)}/questions`, { request });
  }

  /** The answer to a question, waiting up to `waitSec` for it: 200 {reply, selections}, 204 not yet, 410 withdrawn. */
  questionAnswer(runnerId: string, jobId: string, questionId: string, waitSec: number): Promise<ApiReply> {
    return this.call('GET', `${this.runner(runnerId)}/jobs/${encodeURIComponent(jobId)}/questions/${encodeURIComponent(questionId)}?wait=${waitSec}`, undefined, (waitSec + 15) * 1000);
  }

  /** The tools a local MCP server offers, the first time this Mac started it, for Settings → Connectors. */
  reportLocalTools(serverId: string, tools: { name: string; description?: string }[]): Promise<ApiReply> {
    return this.call('PUT', `/api/v1/local-mcp-servers/${encodeURIComponent(serverId)}/tools`, { tools });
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
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...(this.userAgent && { 'user-agent': this.userAgent }) },
        ...(body !== undefined && { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new Unreachable((error as Error).name === 'TimeoutError' ? 'timed out' : 'no connection');
    }
    const text = await response.text().catch(() => '');
    const reply = { status: response.status, body: parseJson(text) };
    const required = updateRequired(reply);
    if (required) {
      for (const listener of this.updateListeners) listener(required);
      throw required;
    }
    return reply;
  }
}

/** One of the page's API calls answered on this Mac by the facade, in-process, as a reply: the path below the origin, a JSON body. */
export type LocalCall = (method: string, path: string, body?: object) => Promise<ApiReply>;

/** The runner's calls about connectors and local servers: our API's while signed in, else the Build store's (P-UA-41). */
export type ServerLists = Pick<RunnerApi, 'listConnectors' | 'listLocalServers' | 'reportLocalTools'>;

/**
 * Those calls as This Mac or a cached account answer them: through the facade, as the page's own
 * calls are, so a Test, a secret's dialog and a run's tool report work with no account.
 */
export function accountOrLocal(api: ServerLists, local: LocalCall, signedIn: () => boolean): ServerLists {
  return {
    listConnectors: () => (signedIn() ? api.listConnectors() : local('GET', '/api/v1/connectors')),
    listLocalServers: () => (signedIn() ? api.listLocalServers() : local('GET', '/api/v1/local-mcp-servers')),
    reportLocalTools: (serverId, tools) => (signedIn()
      ? api.reportLocalTools(serverId, tools)
      : local('PUT', `/api/v1/local-mcp-servers/${encodeURIComponent(serverId)}/tools`, { tools })),
  };
}
