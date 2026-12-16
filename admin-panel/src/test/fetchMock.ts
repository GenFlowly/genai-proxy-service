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
    headers?: Record<string, string>
}

export type MockRoute = MockResponse | ((request: MockRequest) => MockResponse)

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
        const answer = typeof route === 'function' ? route({ url, method, headers, body }) : route
        if (!answer) {
            return new Response(JSON.stringify({ error: `No route for ${method} ${url.pathname}`, code: 'TEST_UNROUTED' }), { status: 404 })
        }
        const status = answer.status ?? 200
        const text = answer.body === undefined || status === 304 ? null : JSON.stringify(answer.body)
        return new Response(text, { status, headers: { 'Content-Type': 'application/json', ...(answer.headers ?? {}) } })
    })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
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
