import { vi } from 'vitest'

export interface MockRequest {
    url: URL
    method: string
    headers: Record<string, string>
    body: unknown
}

export interface MockResponse {
    status?: number
    body?: unknown
    /** Sent as is instead of [body] as JSON, e.g. a CSV export. */
    text?: string
    headers?: Record<string, string>
}

/** A function route may answer later (a Promise), e.g. to hold a page in its loading state. */
export type MockRoute = MockResponse | ((request: MockRequest) => MockResponse | Promise<MockResponse>)

/**
 * Stubs fetch with routes keyed "METHOD /path" (the path without the host; a key with a "?"
 * matches the query too). An unrouted call answers 404, so a page asking for something the
 * test didn't expect shows up as a failure rather than a hang.
 */
export function mockApi(routes: Record<string, MockRoute>) {
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        const method = (init.method ?? 'GET').toUpperCase()
        const headers = Object.fromEntries(
            Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])
        )
        const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
        const route = routes[`${method} ${url.pathname}${url.search}`] ?? routes[`${method} ${url.pathname}`]
        const answer = typeof route === 'function' ? await route({ url, method, headers, body }) : route
        if (!answer) {
            return new Response(JSON.stringify({ error: `No route for ${method} ${url.pathname}`, code: 'TEST_UNROUTED' }), { status: 404 })
        }
        const status = answer.status ?? 200
        if (answer.text !== undefined) {
            return new Response(answer.text, { status, headers: { 'Content-Type': 'text/plain', ...(answer.headers ?? {}) } })
        }
        const text = answer.body === undefined || status === 304 ? null : JSON.stringify(answer.body)
        return new Response(text, { status, headers: { 'Content-Type': 'application/json', ...(answer.headers ?? {}) } })
    })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
}

/** A route that never answers, so the page stays in its loading state. */
export const pending: MockRoute = () => new Promise<MockResponse>(() => undefined)

/** A coded failure carrying the proxy's request id, as an admin route answers one. */
export function failure(requestId: string, status = 500, code = 'INTERNAL_ERROR', error = 'Internal server error'): MockResponse {
    return { status, body: { error, code }, headers: { 'X-Request-Id': requestId } }
}

/** The calls made to [method] [path], in order. */
export function callsTo(fetchMock: ReturnType<typeof mockApi>, method: string, path: string): MockRequest[] {
    return fetchMock.mock.calls
        .map(([input, init = {}]) => {
            const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
            const headers = Object.fromEntries(
                Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v])
            )
            const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
            return { url, method: (init.method ?? 'GET').toUpperCase(), headers, body }
        })
        .filter((call) => call.method === method && call.url.pathname === path)
}
