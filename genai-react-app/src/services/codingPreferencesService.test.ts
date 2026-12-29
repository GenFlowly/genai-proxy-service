import {
    clearCodingPreference,
    listCodingPreferences,
    saveCodingPreference,
} from './codingPreferencesService'
import { fetchWithRetry } from '../utils/apiUtils'
import { endpoints } from '../config/endpoints'
// The contract the proxy's route tests and the Mac app's fake server read too
import preferencesResponse from '../../../genai-proxy-server/src/test/resources/runner-api/preferences.response.json'
import preferenceResponse from '../../../genai-proxy-server/src/test/resources/runner-api/preference.response.json'
import saveRequest from '../../../genai-proxy-server/src/test/resources/runner-api/preference.save.request.json'

jest.mock('../utils/apiUtils')

const mockFetchWithRetry = fetchWithRetry as jest.Mock

const ok = (body?: unknown) => ({ ok: true, status: 200, json: async () => body })
const failed = (status: number, body: string) => ({ ok: false, status, statusText: 'Error', text: async () => body })

describe('codingPreferencesService', () => {
    beforeEach(() => {
        jest.clearAllMocks()
    })

    test('lists the account\'s preferences', async () => {
        mockFetchWithRetry.mockResolvedValue(ok(preferencesResponse))

        const result = await listCodingPreferences('token-1')

        expect(mockFetchWithRetry).toHaveBeenCalledWith(endpoints.codingPreferences, {
            method: 'GET',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-1' },
        })
        expect(result.preferences.map(p => [p.scope, p.id, p.level])).toEqual([['chat', 'C1', 'edit'], ['project', 'P1', 'read']])
        expect(result.preferences[0].mcpServers).toEqual([{ kind: 'connector', id: 'mcp-github' }, { kind: 'local', id: 'lms_3f2a9c' }])
    })

    test('saves a level and servers with the body the contract has', async () => {
        mockFetchWithRetry.mockResolvedValue(ok(preferenceResponse))

        const result = await saveCodingPreference('token-1', 'chat', 'C1', {
            level: 'edit',
            mcpServers: [{ kind: 'connector', id: 'mcp-github' }, { kind: 'local', id: 'lms_3f2a9c' }],
        })

        expect(mockFetchWithRetry).toHaveBeenCalledWith(endpoints.codingPreference('chat', 'C1'), expect.objectContaining({
            method: 'PUT',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token-1' },
        }))
        expect(JSON.parse(mockFetchWithRetry.mock.calls[0][1].body)).toEqual(saveRequest)
        expect(result.name).toBe('Fix the build')
    })

    test('a level alone leaves the servers out of the body, so they are kept', async () => {
        mockFetchWithRetry.mockResolvedValue(ok(preferenceResponse))

        await saveCodingPreference('token-1', 'project', 'P1', { level: 'read' })

        expect(JSON.parse(mockFetchWithRetry.mock.calls[0][1].body)).toEqual({ level: 'read' })
    })

    test('the path names the scope and id', () => {
        expect(endpoints.codingPreference('agent', 'G#1')).toMatch(/\/api\/v1\/coding-preferences\/agent\/G%231$/)
    })

    test('clears one', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: true, status: 204 })

        await clearCodingPreference('token-1', 'project', 'P1')

        expect(mockFetchWithRetry).toHaveBeenCalledWith(endpoints.codingPreference('project', 'P1'), {
            method: 'DELETE',
            changes: expect.anything(),
            headers: { Authorization: 'Bearer token-1' },
        })
    })

    test('a failure carries the server\'s message', async () => {
        mockFetchWithRetry.mockResolvedValue(failed(404, JSON.stringify({ code: 'CODING_PREFERENCE_NOT_FOUND', params: { scope: 'chat' } })))

        await expect(clearCodingPreference('token-1', 'chat', 'C9')).rejects.toThrow('No coding preference is saved for this chat.')
    })
})
