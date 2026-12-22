import React from 'react'
import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useProjects } from '../../hooks/queries/useMemories'
import { getProjects } from '../../services/conversationHistoryService'
import { clearHistoryCache, saveHistoryCache } from '../../components/widgets/ConversationHistoryWidget/historyCache'
import { PROJECTS_QUERY_KEY } from '../../hooks/queries/queryKeys'

jest.mock('../../services/conversationHistoryService')
jest.mock('../../context/AuthContext', () => ({
    useAuth: () => ({
        isAuthenticated: true,
        customerId: 'cust-1',
        getAccessTokenSilently: jest.fn().mockResolvedValue('token'),
    }),
}))

const mockGetProjects = getProjects as jest.Mock
const project = (projectId: string, name: string) => ({ projectId, name, createdAt: 'c', updatedAt: 'u' })

describe('useProjects', () => {
    let client: QueryClient
    const wrapper = ({ children }: { children: React.ReactNode }) =>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>

    beforeEach(() => {
        client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
        clearHistoryCache()
        mockGetProjects.mockReset()
    })

    afterEach(() => clearHistoryCache())

    test("Chat's projects by default, under Chat's key", async () => {
        mockGetProjects.mockResolvedValue({ projects: [project('p1', 'Notes')] })
        const { result } = renderHook(() => useProjects(), { wrapper })

        await waitFor(() => expect(result.current.data).toEqual([project('p1', 'Notes')]))
        expect(mockGetProjects).toHaveBeenCalledWith('token', 'chat')
        expect(client.getQueryData([PROJECTS_QUERY_KEY, 'cust-1', 'chat'])).toEqual([project('p1', 'Notes')])
    })

    test("Build's projects paint from Build's cache, then the server's", async () => {
        saveHistoryCache('cust-1', 'build', {
            items: [], pinned: [], lastKey: null, hasMore: false, projectItems: {},
            projects: [project('pb', 'Cached repo')],
        })
        let answer: (value: unknown) => void = () => {}
        mockGetProjects.mockReturnValue(new Promise(resolve => { answer = resolve }))
        const { result } = renderHook(() => useProjects('build'), { wrapper })

        expect(result.current.data).toEqual([project('pb', 'Cached repo')])
        answer({ projects: [project('pb', 'Repo')] })
        await waitFor(() => expect(result.current.data).toEqual([project('pb', 'Repo')]))
        expect(mockGetProjects).toHaveBeenCalledWith('token', 'build')
    })
})
