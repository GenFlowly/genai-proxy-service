import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ApiError, apiDownload, apiFetch, clearEtagCache, setAccessTokenSource } from './client'
import { callsTo, mockApi } from '../test/fetchMock'
import { TEST_TOKEN } from '../test/auth0Mock'

const URL_KEYS = 'https://api.test/api/v1/admin/system-api-keys'
const KEYS_PATH = '/api/v1/admin/system-api-keys'

async function failure(promise: Promise<unknown>): Promise<ApiError> {
    try {
        await promise
    } catch (error) {
        if (error instanceof ApiError) return error
        throw error
    }
    throw new Error('expected the call to fail')
}

describe('apiFetch', () => {
    beforeEach(() => {
        clearEtagCache()
        setAccessTokenSource(async () => TEST_TOKEN)
    })

    it('sends the Auth0 token as a Bearer header and JSON bodies with their content type', async () => {
        const fetchMock = mockApi({ 'PUT /api/v1/admin/usage-rate-card': { body: { status: 'success' } } })
        await apiFetch('https://api.test/api/v1/admin/usage-rate-card', { method: 'PUT', body: { rateKey: 'basic' } })
        const [call] = callsTo(fetchMock, 'PUT', '/api/v1/admin/usage-rate-card')
        expect(call.headers.authorization).toBe(`Bearer ${TEST_TOKEN}`)
        expect(call.headers['content-type']).toBe('application/json')
        expect(call.body).toEqual({ rateKey: 'basic' })
    })

    it('sends If-None-Match with the last ETag and answers the kept body on 304', async () => {
        const body = { apiKeyStatuses: [{ aiVendor: 'OPENAI' }] }
        let calls = 0
        const fetchMock = mockApi({
            [`GET ${KEYS_PATH}`]: (request) => {
                calls += 1
                if (calls === 1) return { body, headers: { ETag: '"SYSTEM_KEYS:7"' } }
                expect(request.headers['if-none-match']).toBe('"SYSTEM_KEYS:7"')
                return { status: 304, headers: { ETag: '"SYSTEM_KEYS:7"' } }
            },
        })

        const first = await apiFetch(URL_KEYS)
        const second = await apiFetch(URL_KEYS)

        expect(first).toEqual(body)
        expect(second).toBe(first)
        const requests = callsTo(fetchMock, 'GET', KEYS_PATH)
        expect(requests[0].headers['if-none-match']).toBeUndefined()
        expect(requests[1].headers['if-none-match']).toBe('"SYSTEM_KEYS:7"')
    })

    it('replaces the kept body when the ETag changes, and forgets it when a response has none', async () => {
        let version = 0
        const fetchMock = mockApi({
            [`GET ${KEYS_PATH}`]: () => {
                version += 1
                return version < 3 ? { body: { version }, headers: { ETag: `"v${version}"` } } : { body: { version } }
            },
        })

        expect(await apiFetch(URL_KEYS)).toEqual({ version: 1 })
        expect(await apiFetch(URL_KEYS)).toEqual({ version: 2 })
        expect(await apiFetch(URL_KEYS)).toEqual({ version: 3 })
        await apiFetch(URL_KEYS)
        const sent = callsTo(fetchMock, 'GET', KEYS_PATH).map((call) => call.headers['if-none-match'])
        expect(sent).toEqual([undefined, '"v1"', '"v2"', undefined])
    })

    it('never sends If-None-Match on a write', async () => {
        const fetchMock = mockApi({
            [`GET ${KEYS_PATH}`]: { body: { ok: true }, headers: { ETag: '"v1"' } },
            [`POST ${KEYS_PATH}`]: { body: { apiKeyStatus: {} } },
        })
        await apiFetch(URL_KEYS)
        await apiFetch(URL_KEYS, { method: 'POST', body: { aiVendor: 'OPENAI', apiKey: 'sk-test' } })
        expect(callsTo(fetchMock, 'POST', KEYS_PATH)[0].headers['if-none-match']).toBeUndefined()
    })

    it('shows the panel wording of a known code with its params, and the request id', async () => {
        mockApi({
            [`GET ${KEYS_PATH}`]: {
                status: 400,
                body: { error: 'Unknown AI vendor: MISTRALX', code: 'ADMIN_AI_VENDOR_UNKNOWN', params: { vendor: 'MISTRALX' } },
                headers: { 'X-Request-Id': 'req-abc123' },
            },
        })
        const error = await failure(apiFetch(URL_KEYS))
        expect(error.message).toBe('Unknown AI vendor: MISTRALX')
        expect(error.code).toBe('ADMIN_AI_VENDOR_UNKNOWN')
        expect(error.params).toEqual({ vendor: 'MISTRALX' })
        expect(error.status).toBe(400)
        expect(error.requestId).toBe('req-abc123')
    })

    it('says that what was sent is too long to save', async () => {
        mockApi({ [`GET ${KEYS_PATH}`]: { status: 413, body: { error: 'too long', code: 'ITEM_TOO_LARGE' } } })
        expect((await failure(apiFetch(URL_KEYS))).message).toBe('This is too long to save. Make it shorter and try again.')
    })

    it('puts the detail after the message', async () => {
        mockApi({
            [`GET ${KEYS_PATH}`]: {
                status: 500,
                body: { error: 'Internal server error: boom', code: 'INTERNAL_ERROR', detail: 'boom' },
            },
        })
        expect((await failure(apiFetch(URL_KEYS))).message).toBe('Internal server error: boom')
    })

    it("shows the server's English for a code the panel doesn't word", async () => {
        mockApi({
            [`GET ${KEYS_PATH}`]: { status: 400, body: { error: 'Instruction text is too long', code: 'INSTRUCTION_TOO_LONG' } },
        })
        expect((await failure(apiFetch(URL_KEYS))).message).toBe('Instruction text is too long')
    })

    it('words a failure without a message body by its status', async () => {
        mockApi({ [`GET ${KEYS_PATH}`]: { status: 403, headers: { 'X-Request-Id': 'req-403' } } })
        const forbidden = await failure(apiFetch(URL_KEYS))
        expect(forbidden.message).toBe('Admin access required: your account is not on the admin allowlist.')
        expect(forbidden.requestId).toBe('req-403')

        mockApi({ [`GET ${KEYS_PATH}`]: { status: 429, headers: { 'Retry-After': '12' } } })
        expect((await failure(apiFetch(URL_KEYS))).message).toBe('Too many requests. Try again in 12 seconds.')
    })

    it('answers null for a 404 only when asked to', async () => {
        mockApi({ 'GET /api/v1/admin/default-graph': { status: 404, body: { error: 'Not found', code: 'AGENT_NOT_FOUND' } } })
        expect(await apiFetch('https://api.test/api/v1/admin/default-graph', { notFoundAsNull: true })).toBeNull()
        expect((await failure(apiFetch('https://api.test/api/v1/admin/default-graph'))).status).toBe(404)
    })

    it('reports an unreachable server and a missing session without leaking the token', async () => {
        vi.stubGlobal('fetch', async () => {
            throw new TypeError(`Failed to fetch with ${TEST_TOKEN}`)
        })
        const offline = await failure(apiFetch(URL_KEYS))
        expect(offline.status).toBe(0)
        expect(offline.message).not.toContain(TEST_TOKEN)

        setAccessTokenSource(async () => {
            throw new Error('login_required')
        })
        const signedOut = await failure(apiFetch(URL_KEYS))
        expect(signedOut.status).toBe(401)
        expect(signedOut.message).toBe('Your session has ended. Sign in again.')
    })
})

describe('apiDownload', () => {
    beforeEach(() => {
        setAccessTokenSource(async () => TEST_TOKEN)
    })

    it('fetches a file with the Bearer header, never with the token in the URL', async () => {
        const csv = 'date,category\r\n2026-12-16,llm\r\n'
        const fetchMock = mockApi({ 'GET /api/v1/admin/customers/usage.csv': { text: csv, headers: { 'Content-Type': 'text/csv' } } })

        const blob = await apiDownload('https://api.test/api/v1/admin/customers/usage.csv?customerId=CU1&from=2026-12-01&to=2026-12-16')

        expect(await blob.text()).toBe(csv)
        const [call] = callsTo(fetchMock, 'GET', '/api/v1/admin/customers/usage.csv')
        expect(call.headers.authorization).toBe(`Bearer ${TEST_TOKEN}`)
        expect(call.url.href).not.toContain(TEST_TOKEN)
    })

    it('turns a refused export into a coded error with its request id', async () => {
        mockApi({
            'GET /api/v1/admin/customers/usage.csv': {
                status: 400,
                body: { error: 'bad range', code: 'USAGE_RANGE_INVALID', params: { max: '90' } },
                headers: { 'X-Request-Id': 'req-csv' },
            },
        })

        const error = await failure(apiDownload('https://api.test/api/v1/admin/customers/usage.csv?customerId=CU1'))
        expect(error.code).toBe('USAGE_RANGE_INVALID')
        expect(error.message).toBe('Pick a range of at most 90 days that ends on or after it starts')
        expect(error.requestId).toBe('req-csv')
    })
})
