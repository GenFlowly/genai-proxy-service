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

  heartbeat(runnerId: string, body: { adapters: AdapterInfo[] }): Promise<ApiReply> {
    return this.call('POST', `/api/v1/desktop/runners/${encodeURIComponent(runnerId)}/heartbeat`, body);
  }

  private async call(method: string, path: string, body: object): Promise<ApiReply> {
    const token = this.token();
    if (!token) return { status: 401, body: null };
    let response;
    try {
      response = await this.fetchImpl(`${this.apiOrigin}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new Unreachable((error as Error).name === 'TimeoutError' ? 'timed out' : 'no connection');
    }
    const text = await response.text().catch(() => '');
    return { status: response.status, body: parseJson(text) };
  }
}
