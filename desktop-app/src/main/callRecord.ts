/** One of the page's calls and what it was answered: the target with its query, and the code of a refusal. */
export interface CallRecord {
  method: string;
  target: string;
  status: number;
  code: string | null;
}

const KEPT = 5_000;

/**
 * The facade with each call and its answer noted in `calls`, for the end-to-end suites: runner.log
 * leaves the query and the code out, as they can name a person's items, so this stays in memory and
 * is for an unpackaged app alone.
 */
export function recorded(api: (raw: Request) => Promise<Response>, calls: CallRecord[]): (raw: Request) => Promise<Response> {
  return async (raw) => {
    const url = new URL(raw.url);
    const response = await api(raw);
    const body = response.status >= 400 ? ((await response.clone().json().catch(() => null)) as { code?: unknown } | null) : null;
    calls.push({ method: raw.method, target: `${url.pathname.replace(/^\/api(?=\/)/, '')}${url.search}`, status: response.status, code: typeof body?.code === 'string' ? body.code : null });
    if (calls.length > KEPT) calls.shift();
    return response;
  };
}
