import { listParts } from '../../services/partService'
import { endpoints } from '../../config/endpoints'
import * as apiUtils from '../../utils/apiUtils'
import { ServerMessageError } from '../../utils/serverMessage'

jest.mock('../../utils/apiUtils', () => ({ fetchWithRetry: jest.fn() }))

const fetchMock = () => apiUtils.fetchWithRetry as jest.Mock
const ok = (body: unknown) => ({ ok: true, json: async () => body })
const refused = (status: number, body: unknown) => ({
    ok: false, status, statusText: 'Refused', json: async () => body, clone() { return this },
})

describe('partService', () => {
    beforeEach(() => jest.clearAllMocks())

    test('a list by scope, with its page', async () => {
        fetchMock().mockResolvedValue(ok({ parts: [], nextCursor: null }))
        await listParts('tok', 'mine')
        await listParts('tok', 'library', { cursor: 'abc', limit: 5 })
        expect(fetchMock().mock.calls.map(c => c[0])).toEqual([
            `${endpoints.parts}?scope=mine`,
            `${endpoints.parts}?scope=library&cursor=abc&limit=5`,
        ])
        expect(fetchMock().mock.calls[0][1]).toEqual({ method: 'GET', headers: { Authorization: 'Bearer tok' } })
    })

    test('a refusal carries the server\'s code and params', async () => {
        fetchMock().mockResolvedValue(refused(400, { error: "Unknown list of parts: 'x'.", code: 'PART_SCOPE_UNKNOWN_X', params: { scope: 'x' } }))
        const error = await listParts('tok', 'mine').catch(e => e)
        expect(error).toBeInstanceOf(ServerMessageError)
        expect(error).toMatchObject({ status: 400, code: 'PART_SCOPE_UNKNOWN_X', params: { scope: 'x' }, message: "Unknown list of parts: 'x'." })
    })
})
