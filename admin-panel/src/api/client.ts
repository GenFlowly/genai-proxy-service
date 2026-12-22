import { ServerMessageBody, serverMessageText, statusText } from './messages'

/** A failed call: English text for a person, plus what support needs to find it in the logs. */
export class ApiError extends Error {
    readonly status: number
    readonly code: string | null
    readonly params: Record<string, string> | null
    readonly detail: string | null
    /** The proxy's X-Request-Id for this call, when the response carried one. */
    readonly requestId: string | null
    /** The error body as the proxy sent it, for a refusal that carries more than a message (the agents a helper is used by). */
    readonly body: unknown

    constructor(init: {
        message: string
        status: number
        code?: string | null
        params?: Record<string, string> | null
        detail?: string | null
        requestId?: string | null
        body?: unknown
    }) {
        super(init.message)
        this.name = 'ApiError'
        this.status = init.status
        this.code = init.code ?? null
        this.params = init.params ?? null
        this.detail = init.detail ?? null
        this.requestId = init.requestId ?? null
        this.body = init.body
    }
}

type TokenSource = () => Promise<string>

let tokenSource: TokenSource | null = null

/** Wires the Auth0 token getter in; every call asks it for a fresh (cached) access token. */
export function setAccessTokenSource(source: TokenSource | null): void {
    tokenSource = source
}

interface CachedBody {
    etag: string
    body: unknown
}

/** Most URLs the panel GETs in one session is a few dozen; the bound keeps a long session's memory flat. */
const ETAG_CACHE_LIMIT = 200
const etagCache = new Map<string, CachedBody>()

function rememberBody(url: string, entry: CachedBody): void {
    etagCache.delete(url)
    etagCache.set(url, entry)
    if (etagCache.size > ETAG_CACHE_LIMIT) {
        const oldest = etagCache.keys().next().value
        if (oldest !== undefined) etagCache.delete(oldest)
    }
}

/** Drops every remembered body, e.g. when the signed-in account changes. */
export function clearEtagCache(): void {
    etagCache.clear()
}

export interface ApiRequest {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH'
    /** Sent as JSON. */
    body?: unknown
    /** Answer null for a 404 instead of failing (a resource that may not exist yet). */
    notFoundAsNull?: boolean
}

async function accessToken(): Promise<string> {
    if (!tokenSource) throw new ApiError({ message: statusText(401), status: 401 })
    try {
        return await tokenSource()
    } catch {
        throw new ApiError({ message: statusText(401), status: 401 })
    }
}

async function readBody(response: Response): Promise<unknown> {
    const text = await response.text()
    if (!text) return undefined
    try {
        return JSON.parse(text)
    } catch {
        return text
    }
}

async function errorOf(response: Response): Promise<ApiError> {
    const requestId = response.headers.get('X-Request-Id')
    const retryAfter = Number(response.headers.get('Retry-After'))
    const body = await readBody(response).catch(() => undefined)
    const message = body && typeof body === 'object' ? (body as ServerMessageBody) : null
    return new ApiError({
        message: serverMessageText(message, statusText(response.status, Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null)),
        status: response.status,
        code: message?.code,
        params: message?.params,
        detail: message?.detail,
        requestId,
        body,
    })
}

/**
 * The one way the panel calls the proxy: a Bearer token from Auth0, JSON in and out, and the
 * proxy's error body turned into an [ApiError]. A GET sends `If-None-Match` with the last ETag
 * seen for its URL and, on 304, answers the body it kept from that response.
 */
export async function apiFetch<T>(url: string, request: ApiRequest & { notFoundAsNull: true }): Promise<T | null>
export async function apiFetch<T>(url: string, request?: ApiRequest): Promise<T>
export async function apiFetch<T>(url: string, request: ApiRequest = {}): Promise<T | null> {
    const method = request.method ?? 'GET'
    const headers: Record<string, string> = { Authorization: `Bearer ${await accessToken()}` }
    if (request.body !== undefined) headers['Content-Type'] = 'application/json'
    const cached = method === 'GET' ? etagCache.get(url) : undefined
    if (cached) headers['If-None-Match'] = cached.etag

    let response: Response
    try {
        response = await fetch(url, {
            method,
            headers,
            body: request.body === undefined ? undefined : JSON.stringify(request.body),
        })
    } catch {
        throw new ApiError({ message: statusText(0), status: 0 })
    }

    if (response.status === 304 && cached) {
        rememberBody(url, cached)
        return cached.body as T
    }
    if (response.status === 404 && request.notFoundAsNull) return null
    if (!response.ok) throw await errorOf(response)

    const body = await readBody(response)
    if (method === 'GET') {
        const etag = response.headers.get('ETag')
        if (etag) rememberBody(url, { etag, body })
        else etagCache.delete(url)
    }
    return body as T
}

/**
 * A file the proxy sends (a CSV export) as a Blob, through the same Bearer header and coded
 * errors as [apiFetch]. The token never goes into a URL, so a download link can't leak it.
 * Nothing is kept: every call fetches the file again.
 */
export async function apiDownload(url: string): Promise<Blob> {
    const headers = { Authorization: `Bearer ${await accessToken()}` }
    let response: Response
    try {
        response = await fetch(url, { method: 'GET', headers })
    } catch {
        throw new ApiError({ message: statusText(0), status: 0 })
    }
    if (!response.ok) throw await errorOf(response)
    return response.blob()
}

/**
 * A POST whose answer streams (a Try it run): the same Bearer header and coded errors as
 * [apiFetch], and the Response itself to read as it arrives. [signal] aborts the stream.
 */
export async function apiStream(url: string, body: unknown, signal?: AbortSignal): Promise<Response> {
    const headers = { Authorization: `Bearer ${await accessToken()}`, 'Content-Type': 'application/json' }
    let response: Response
    try {
        response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal })
    } catch (e) {
        if (signal?.aborted) throw e
        throw new ApiError({ message: statusText(0), status: 0 })
    }
    if (!response.ok) throw await errorOf(response)
    return response
}
