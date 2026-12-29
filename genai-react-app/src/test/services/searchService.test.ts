import { searchContent } from '../../services/searchService'
import { fetchWithRetry } from '../../utils/apiUtils'

jest.mock('../../utils/apiUtils')

const mockFetch = fetchWithRetry as jest.Mock

describe('searchContent', () => {
    test('encodes the query and limits the types', async () => {
        mockFetch.mockResolvedValue({ ok: true, json: async () => ({ results: [{ key: 'a' }], notice: 'SEARCH_KEYWORD_ONLY' }) })

        const found = await searchContent('token', 'a&b', ['memory'])

        expect(found).toEqual({ results: [{ key: 'a' }], notice: 'SEARCH_KEYWORD_ONLY' })
        const [url, options] = mockFetch.mock.calls[0]
        expect(url).toContain('/search?q=a%26b&types=memory')
        expect(options.headers.Authorization).toBe('Bearer token')
    })

    test("keeps conversation hits to the page's space", async () => {
        mockFetch.mockReset()
        mockFetch.mockResolvedValue({ ok: true, json: async () => ({ results: [] }) })

        await searchContent('token', 'x', ['conversation'], 'build')
        await searchContent('token', 'x', ['conversation'], 'chat')

        expect(mockFetch.mock.calls[0][0]).toMatch(/\/search\?q=x&types=conversation&space=build$/)
        expect(mockFetch.mock.calls[1][0]).toMatch(/&space=chat$/)
    })

    test('a search without a space names none', async () => {
        mockFetch.mockReset()
        mockFetch.mockResolvedValue({ ok: true, json: async () => ({ results: [] }) })

        await searchContent('token', 'x', ['memory'])

        expect(mockFetch.mock.calls[0][0]).not.toContain('space=')
    })

    test('throws on a failed response', async () => {
        mockFetch.mockResolvedValue({ ok: false, status: 500, statusText: 'Server Error' })
        await expect(searchContent('token', 'a', ['memory'])).rejects.toThrow('Search failed: 500')
    })

    test('a search that is not set up says which setting is missing', async () => {
        mockFetch.mockResolvedValue({
            ok: false,
            status: 409,
            statusText: 'Conflict',
            json: async () => ({ code: 'SEARCH_NOT_CONFIGURED', reason: 'EMBEDDING_KEY_MISSING' }),
        })
        await expect(searchContent('token', 'a', ['memory'])).rejects.toMatchObject({
            status: 409,
            code: 'SEARCH_NOT_CONFIGURED',
            reason: 'EMBEDDING_KEY_MISSING',
        })
    })
})
