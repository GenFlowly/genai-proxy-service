import React from 'react'
import { render, screen, waitFor, fireEvent, act, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import ConversationHistoryComponent from '../../../../components/widgets/ConversationHistoryWidget/ConversationHistoryComponent'
import { useAuth } from '../../../../context/AuthContext'
import { useConversation } from '../../../../context/ConversationContext'
import {
    getCustomerConversations,
    getPinnedConversations,
    deleteConversation,
    pinConversation,
    unpinConversation,
    getProjects,
    getProjectConversations,
    createProject,
    renameProject,
    deleteProject,
    assignConversationToProject,
    unassignConversationFromProject,
} from '../../../../services/conversationHistoryService'
import { clearHistoryCache, loadHistoryCache, saveHistoryCache, setExpandedProject } from '../../../../components/widgets/ConversationHistoryWidget/historyCache'
import { CONVERSATION_LIST_CHANGED_EVENT } from '../../../../constants/events'
import { noteEngineReady } from '../../../../stores/engineStore'
import { ChangeReplacedError } from '../../../../utils/changeOrder'
import { ServerMessageError } from '../../../../utils/serverMessage'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { answerCalls } from '../../../utils/answerCalls'

jest.mock('../../../../context/AuthContext')
jest.mock('../../../../context/ConversationContext')
jest.mock('../../../../context/ToastContext', () => ({
    useToast: () => ({ showToast: mockShowToast }),
}))
jest.mock('../../../../services/conversationHistoryService')
let mockParams = { conversationId: undefined as string | undefined }
let mockPathname = '/chat'

jest.mock('react-router', () => ({
    useNavigate: () => mockNavigate,
    useParams: () => mockParams,
    useLocation: () => ({ pathname: mockPathname }),
}))
jest.mock('../../../../components/widgets/ConversationHistoryWidget/ConversationHistory.module.scss', () => ({}), { virtual: true })

const mockNavigate = jest.fn()
const mockShowToast = jest.fn()
const mockStartConversationInProject = jest.fn()
const mockClearPendingProject = jest.fn()
const mockGetAccessTokenSilently = jest.fn().mockResolvedValue('mock-token')
const mockGetCustomerConversations = getCustomerConversations as jest.Mock
const mockGetPinnedConversations = getPinnedConversations as jest.Mock
const mockGetProjects = getProjects as jest.Mock
const mockGetProjectConversations = getProjectConversations as jest.Mock
const mockCreateProject = createProject as jest.Mock
const mockAssignToProject = assignConversationToProject as jest.Mock
const mockUnassignFromProject = unassignConversationFromProject as jest.Mock

// A row's Move, Pin and Delete sit behind its More actions button
const openRowMenu = (conversationId: string) =>
    fireEvent.click(screen.getByTestId(`conv-history-item-${conversationId}-more`))

// A promise the test answers when it chooses, standing in for a request on its way
const deferred = <T,>() => {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
}

const defaultConversations = [
    { conversationId: 'conv-1', title: 'First Chat', createdAt: null, updatedAt: null },
    { conversationId: 'conv-2', title: null, createdAt: null, updatedAt: null },
]

function setupMocks({
    isAuthenticated = true,
    conversationId = '',
    conversationTitle = null as string | null,
    activeId = undefined as string | undefined,
    pendingProjectId = null as string | null,
    conversationSpace = undefined as 'chat' | 'build' | null | undefined,
    hostIdentity = null as unknown,
} = {}) {
    mockParams = { conversationId: activeId }
    mockGetAccessTokenSilently.mockResolvedValue('mock-token')
    ;(useAuth as jest.Mock).mockReturnValue({
        isAuthenticated,
        customerId: 'cust-1',
        getAccessTokenSilently: mockGetAccessTokenSilently,
        hostIdentity,
    })
    ;(useConversation as jest.Mock).mockReturnValue({
        conversationId,
        conversationSpace,
        conversationTitle,
        pendingProjectId,
        startConversationInProject: mockStartConversationInProject,
        clearPendingProject: mockClearPendingProject,
    })
}

describe('ConversationHistoryComponent', () => {
    beforeEach(() => {
        jest.clearAllMocks()
        mockPathname = '/chat'
        clearHistoryCache() // The module-level SWR cache must not leak between tests
        sessionStorage.clear()
        setupMocks()
        mockGetCustomerConversations.mockResolvedValue({
            conversations: defaultConversations,
            lastEvaluatedKey: null,
        })
        mockGetPinnedConversations.mockResolvedValue({ conversations: [] })
        mockGetProjects.mockResolvedValue({ projects: [] })
        mockGetProjectConversations.mockResolvedValue({ conversations: [], lastEvaluatedKey: null })
    })

    describe('as this Mac or a cached account', () => {
        const LOCAL = { mode: 'local', user: { id: 'local', name: 'This Mac' } }

        test.each([
            ['local', LOCAL],
            ['cached', { mode: 'cached', user: { id: 'c-9', name: 'Ada' } }],
        ])("%s: Chat's lists are asked for: they live on this Mac (I-9 rule 39)", async (_mode, hostIdentity) => {
            setupMocks({ hostIdentity })
            render(<ConversationHistoryComponent />)
            expect(await screen.findByTestId('conv-history-item-conv-1')).toBeInTheDocument()
            expect(mockGetCustomerConversations).toHaveBeenCalledWith('mock-token', expect.any(Number), null, 'chat')
        })

        test("Build's lists are asked for as always: they live on this Mac", async () => {
            mockPathname = '/build'
            setupMocks({ hostIdentity: LOCAL })
            render(<ConversationHistoryComponent />)
            expect(await screen.findByTestId('conv-history-item-conv-1')).toBeInTheDocument()
            expect(mockGetCustomerConversations).toHaveBeenCalledWith('mock-token', expect.any(Number), null, 'build')
        })
    })

    describe('mobile menu', () => {
        const pinnedConversation = { conversationId: 'conv-pinned', title: 'Pinned Chat', createdAt: null, updatedAt: null }

        test('the Chats widget holds Pinned and Recents and collapses from its header', async () => {
            mockGetPinnedConversations.mockResolvedValue({ conversations: [pinnedConversation] })
            render(<ConversationHistoryComponent menu />)

            expect(await screen.findByText('Pinned Chat')).toBeVisible()
            const heading = screen.getByTestId('conv-history-history-heading')
            expect(heading).toHaveTextContent('Chats')
            expect(within(screen.getByRole('heading', { name: 'Chats' })).getByRole('button')).toBe(heading)
            expect(screen.getByText('Pinned')).toBeInTheDocument()
            expect(screen.getByText('Recents')).toBeInTheDocument()
            expect(screen.getByTestId('chats-widget').className).toMatch(/touch/)

            fireEvent.click(heading)
            expect(heading).toHaveAttribute('aria-expanded', 'false')
            expect(screen.getByText('Pinned Chat')).not.toBeVisible()

            fireEvent.click(heading)
            expect(screen.getByText('Pinned Chat')).toBeVisible()
        })

        test('labels a conversation without a title instead of showing its id', async () => {
            mockGetCustomerConversations.mockResolvedValue({
                conversations: [{ conversationId: 'conv-raw-id', title: '', createdAt: null, updatedAt: null }],
                lastEvaluatedKey: null,
            })
            render(<ConversationHistoryComponent menu />)

            expect(await screen.findByText('Untitled conversation')).toBeInTheDocument()
            expect(screen.queryByText('conv-raw-id')).not.toBeInTheDocument()
        })

        test('desktop: the same Chats card, with the raw id for untitled rows', async () => {
            mockGetPinnedConversations.mockResolvedValue({ conversations: [pinnedConversation] })
            mockGetCustomerConversations.mockResolvedValue({
                conversations: [{ conversationId: 'conv-raw-id', title: '', createdAt: null, updatedAt: null }],
                lastEvaluatedKey: null,
            })
            render(<ConversationHistoryComponent />)

            expect(await screen.findByText('Pinned Chat')).toBeInTheDocument()
            expect(screen.getByTestId('conv-history-history-heading')).toHaveTextContent('Chats')
            expect(screen.getByTestId('chats-widget').className).not.toMatch(/touch/)
            expect(screen.getByText('Pinned')).toBeInTheDocument()
            expect(screen.getByText('Recents')).toBeInTheDocument()
            expect(screen.getByText('conv-raw-id')).toBeInTheDocument()
            expect(screen.getByText('Pinned Chat')).toBeInTheDocument()
        })
    })

    test('renders Recents heading once conversations load', async () => {
        render(<ConversationHistoryComponent />)
        await waitFor(() => {
            expect(screen.getByText('Recents')).toBeInTheDocument()
        })
    })

    test('renders Pinned heading above Recents when there are pinned conversations', async () => {
        mockGetPinnedConversations.mockResolvedValue({
            conversations: [
                { conversationId: 'conv-pinned', title: 'Pinned Chat', createdAt: null, updatedAt: null },
            ],
        })

        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByText('Pinned')).toBeInTheDocument()
        })
        const pinnedHeading = screen.getByText('Pinned')
        const recentHeading = screen.getByText('Recents')
        // Pinned section renders before Recent
        expect(
            pinnedHeading.compareDocumentPosition(recentHeading) & Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy()
        // Both headings share the same style
        expect(pinnedHeading.className).toBe(recentHeading.className)
    })

    test('shows skeleton while loading', () => {
        // Keep every load pending so isLoading stays true and nothing lands after the test
        mockGetCustomerConversations.mockReturnValue(new Promise(() => {}))
        mockGetPinnedConversations.mockReturnValue(new Promise(() => {}))
        mockGetProjects.mockReturnValue(new Promise(() => {}))
        render(<ConversationHistoryComponent />)
        // skeleton items rendered (5 divs from Array.from({ length: 5 }))
        // We can just check the loading state doesn't show the list
        expect(screen.queryByRole('list')).not.toBeInTheDocument()
    })

    test('renders conversation list after fetch', async () => {
        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
        })

        expect(screen.getByTestId('conv-history-item-conv-2')).toBeInTheDocument()
        // First conv shows title, second shows conversationId as fallback
        expect(screen.getByText('First Chat')).toBeInTheDocument()
        expect(screen.getByText('conv-2')).toBeInTheDocument()
    })

    test('with no conversations the Projects panel still offers its create control', async () => {
        mockGetCustomerConversations.mockResolvedValue({
            conversations: [],
            lastEvaluatedKey: null,
        })

        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('conv-history-new-project')).toBeInTheDocument()
        })
        expect(screen.getByText('Projects')).toBeInTheDocument()
        // The History panel below shows its own empty state
        expect(within(screen.getByTestId('chats-widget')).getByText('No conversations yet')).toBeInTheDocument()
    })

    test('Projects and Chats render as separate widgets in one scrolling column', async () => {
        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('projects-widget')).toBeInTheDocument()
        })
        const projectsPane = screen.getByTestId('projects-widget')
        const historyPane = screen.getByTestId('chats-widget')

        // Projects panel holds the Projects content; History holds Pinned/Recents
        expect(within(projectsPane).getByText('Projects')).toBeInTheDocument()
        expect(within(projectsPane).getByTestId('conv-history-new-project')).toBeInTheDocument()
        expect(within(historyPane).getByText('Recents')).toBeInTheDocument()
        expect(within(historyPane).queryByText('Projects')).not.toBeInTheDocument()

        // Stacked: Projects pane precedes the History pane
        expect(
            projectsPane.compareDocumentPosition(historyPane) & Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy()

        // Both sit in one column that scrolls as a whole, with no divider
        // between them; the rows grow each card instead of scrolling inside it
        const stack = screen.getByTestId('history-stack')
        expect(stack).toContainElement(projectsPane)
        expect(stack).toContainElement(historyPane)
        expect(screen.queryByRole('separator')).not.toBeInTheDocument()
        expect(screen.getByTestId('history-scroll-list').className).not.toMatch(/scrollArea/)
    })

    test('shows error state when fetch fails', async () => {
        mockGetCustomerConversations.mockRejectedValue(new Error('Network error'))

        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByText('Failed to load history')).toBeInTheDocument()
        })
    })

    describe("once the Mac app's engine is ready (UA-823)", () => {
        const starting = () => new ServerMessageError('Starting the engine…', 503, 'ENGINE_STARTING')
        const project = { projectId: 'PRJ1', name: 'Kitchen', createdAt: null, updatedAt: null }
        const asked = () => [mockGetCustomerConversations, mockGetPinnedConversations, mockGetProjects, mockGetProjectConversations].map(call => call.mock.calls.length)

        test('the chats, the pinned ones, the projects and an open project that failed are asked for again, and nothing else', async () => {
            mockGetCustomerConversations.mockRejectedValueOnce(starting())
            mockGetPinnedConversations.mockRejectedValueOnce(starting())
            mockGetProjects.mockRejectedValueOnce(starting()).mockResolvedValue({ projects: [project] })
            mockGetProjectConversations.mockRejectedValueOnce(starting()).mockResolvedValue({ conversations: [{ conversationId: 'in-1', title: 'Quinces', projectId: 'PRJ1', createdAt: null, updatedAt: null }], lastEvaluatedKey: null })
            setExpandedProject('PRJ1', true)
            render(<ConversationHistoryComponent />)
            expect(await screen.findByText('Failed to load history')).toBeInTheDocument()
            expect(asked()).toEqual([1, 1, 1, 0])

            await act(async () => noteEngineReady())
            expect(await screen.findByTestId('conv-history-item-conv-1')).toBeInTheDocument()
            expect(await screen.findByTestId('conv-history-project-PRJ1')).toBeInTheDocument()
            expect(asked()).toEqual([2, 2, 2, 1])

            await act(async () => noteEngineReady())
            expect(await screen.findByText('Quinces')).toBeInTheDocument()
            expect(asked()).toEqual([2, 2, 2, 2])

            await act(async () => noteEngineReady())
            expect(asked()).toEqual([2, 2, 2, 2])
        })

        test('a refusal that lands after the engine got ready is asked again too', async () => {
            const refused = deferred<never>()
            mockGetCustomerConversations.mockReturnValueOnce(refused.promise)
            render(<ConversationHistoryComponent />)
            await waitFor(() => expect(mockGetCustomerConversations).toHaveBeenCalledTimes(1))
            await act(async () => noteEngineReady())
            await act(async () => refused.reject(starting()))
            expect(await screen.findByTestId('conv-history-item-conv-1')).toBeInTheDocument()
            expect(mockGetCustomerConversations).toHaveBeenCalledTimes(2)
        })

        test('nothing asks again by itself while it is not', async () => {
            mockGetCustomerConversations.mockRejectedValue(starting())
            render(<ConversationHistoryComponent />)
            await screen.findByText('Failed to load history')
            await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)) })
            expect(mockGetCustomerConversations).toHaveBeenCalledTimes(1)
        })
    })

    test('a project the engine may have made is not called failed: its own notice says what became of it (UA-847)', async () => {
        mockCreateProject.mockRejectedValueOnce(new ServerMessageError('x', 502, 'ENGINE_STOPPED')).mockRejectedValueOnce(new Error('nope'))
        jest.spyOn(console, 'error').mockImplementation(() => {})
        render(<ConversationHistoryComponent />)
        fireEvent.click(await screen.findByTestId('conv-history-new-project'))
        fireEvent.change(screen.getByPlaceholderText('Project name'), { target: { value: 'My Research' } })
        await act(async () => { fireEvent.click(screen.getByTestId('new-project-create-btn')) })
        expect(mockShowToast).not.toHaveBeenCalled()
        await act(async () => { fireEvent.click(screen.getByTestId('new-project-create-btn')) })
        expect(mockShowToast).toHaveBeenCalledTimes(1)
    })

    test('does not fetch when not authenticated', async () => {
        setupMocks({ isAuthenticated: false })

        render(<ConversationHistoryComponent />)

        await act(async () => {})
        expect(mockGetCustomerConversations).not.toHaveBeenCalled()
    })

    test('navigates to conversation on item click', async () => {
        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
        })

        fireEvent.click(screen.getByTestId('conv-history-item-conv-1'))
        expect(mockNavigate).toHaveBeenCalledWith('/chat/conv-1')
    })

    describe('unread replies', () => {
        const unread = { conversationId: 'conv-1', title: 'First Chat', createdAt: null, updatedAt: null, unread: true }

        test('a chat with a reply since it was last read shows a dot', async () => {
            mockGetCustomerConversations.mockResolvedValue({ conversations: [unread], lastEvaluatedKey: null })
            render(<ConversationHistoryComponent />)

            await waitFor(() => expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument())
            expect(within(screen.getByTestId('conv-history-item-conv-1')).getByTestId('conv-history-unread-dot')).toBeInTheDocument()
        })

        test('opening it clears the dot at once', async () => {
            mockGetCustomerConversations.mockResolvedValue({ conversations: [unread], lastEvaluatedKey: null })
            render(<ConversationHistoryComponent />)
            await waitFor(() => expect(screen.getByTestId('conv-history-unread-dot')).toBeInTheDocument())

            fireEvent.click(screen.getByTestId('conv-history-item-conv-1'))

            await waitFor(() => expect(screen.queryByTestId('conv-history-unread-dot')).not.toBeInTheDocument())
        })

        test('the chat on screen never shows one', async () => {
            setupMocks({ activeId: 'conv-1' })
            mockGetCustomerConversations.mockResolvedValue({ conversations: [unread], lastEvaluatedKey: null })
            render(<ConversationHistoryComponent />)

            await waitFor(() => expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument())
            expect(screen.queryByTestId('conv-history-unread-dot')).not.toBeInTheDocument()
        })

        test('coming back to the tab refreshes the list', async () => {
            render(<ConversationHistoryComponent />)
            await waitFor(() => expect(mockGetCustomerConversations).toHaveBeenCalledTimes(1))

            act(() => { document.dispatchEvent(new Event('visibilitychange')) })

            await waitFor(() => expect(mockGetCustomerConversations).toHaveBeenCalledTimes(2))
            expect(mockGetPinnedConversations).toHaveBeenCalledTimes(2)
        })
    })

    test('fires onSelect synchronously on item click, alongside navigate', async () => {
        const onSelect = jest.fn()
        render(<ConversationHistoryComponent onSelect={onSelect} />)

        await waitFor(() => {
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
        })

        fireEvent.click(screen.getByTestId('conv-history-item-conv-1'))
        // Lets a mobile overlay close itself immediately instead of waiting
        // on the (async, failure-prone) conversation load
        expect(onSelect).toHaveBeenCalledTimes(1)
        expect(mockNavigate).toHaveBeenCalledWith('/chat/conv-1')
    })

    // Replaces the panel's observer with a stub whose callbacks the test can
    // fire, simulating the end sentinel scrolling into view
    const stubIntersectionObserver = () => {
        const callbacks: IntersectionObserverCallback[] = []
        const real = window.IntersectionObserver
        window.IntersectionObserver = class {
            constructor(cb: IntersectionObserverCallback) {
                callbacks.push(cb)
            }
            observe = jest.fn()
            disconnect = jest.fn()
            unobserve = jest.fn()
        } as unknown as typeof IntersectionObserver
        return {
            reachEnd: () => act(() => {
                callbacks[callbacks.length - 1](
                    [{ isIntersecting: true } as IntersectionObserverEntry],
                    {} as IntersectionObserver,
                )
            }),
            restore: () => { window.IntersectionObserver = real },
        }
    }

    test('auto-loads the next page when the end of the list scrolls into view', async () => {
        const page2 = [{ conversationId: 'conv-3', title: 'Third', createdAt: null, updatedAt: null }]
        mockGetCustomerConversations
            .mockResolvedValueOnce({ conversations: defaultConversations, lastEvaluatedKey: 'page2-key' })
            .mockResolvedValueOnce({ conversations: page2, lastEvaluatedKey: null })

        const io = stubIntersectionObserver()
        try {
            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByTestId('history-end-sentinel')).toBeInTheDocument()
            })
            // No manual button in the normal idle state
            expect(screen.queryByTestId('conv-history-load-more')).not.toBeInTheDocument()

            io.reachEnd()

            await waitFor(() => {
                expect(screen.getByTestId('conv-history-item-conv-3')).toBeInTheDocument()
            })
            // Original items still present; next page requested from the cursor
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
            expect(mockGetCustomerConversations).toHaveBeenLastCalledWith('mock-token', 15, 'page2-key', 'chat')
        } finally {
            io.restore()
        }
    })

    test('a failed page load retries itself, with no Load more button', async () => {
        const page2 = [{ conversationId: 'conv-3', title: 'Third', createdAt: null, updatedAt: null }]
        mockGetCustomerConversations
            .mockResolvedValueOnce({ conversations: defaultConversations, lastEvaluatedKey: 'page2-key' })
            .mockRejectedValueOnce(new Error('boom'))
            .mockResolvedValueOnce({ conversations: page2, lastEvaluatedKey: null })

        jest.useFakeTimers()
        const io = stubIntersectionObserver()
        try {
            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByTestId('history-end-sentinel')).toBeInTheDocument()
            })

            io.reachEnd()

            // The failure pauses auto-loading (no live sentinel) and shows no button
            await waitFor(() => {
                expect(screen.queryByTestId('history-end-sentinel')).not.toBeInTheDocument()
            })
            expect(screen.queryByText('Load more')).not.toBeInTheDocument()

            // The first backoff retry (2s) fetches the same page again. Timers
            // are fake, so this waitFor moves the clock instead of waiting.
            await waitFor(() => {
                expect(screen.getByTestId('conv-history-item-conv-3')).toBeInTheDocument()
            }, { timeout: 4000 })
            expect(mockGetCustomerConversations).toHaveBeenLastCalledWith('mock-token', 15, 'page2-key', 'chat')
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
        } finally {
            io.restore()
            jest.useRealTimers()
        }
    })

    test('collapsing Chats stops auto-loading more pages: no live end sentinel, no extra fetch', async () => {
        mockGetCustomerConversations.mockResolvedValueOnce({ conversations: defaultConversations, lastEvaluatedKey: 'page2-key' })

        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('history-end-sentinel')).toBeInTheDocument()
        })

        fireEvent.click(screen.getByTestId('conv-history-history-heading'))

        // Nothing visible to reach the end of anymore — the sentinel (and the
        // IntersectionObserver behind it) is gone entirely, not just inert
        await waitFor(() => {
            expect(screen.queryByTestId('history-end-sentinel')).not.toBeInTheDocument()
        })
        expect(mockGetCustomerConversations).toHaveBeenCalledTimes(1)
    })

    test('collapsing Projects only collapses the Projects panel; History is a separate widget and stays put', async () => {
        mockGetProjects.mockResolvedValue({
            projects: [{ projectId: 'proj-1', name: 'Project One', createdAt: null, updatedAt: null }],
        })

        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('conv-history-projects-heading')).toBeInTheDocument()
        })
        expect(screen.getByTestId('conv-history-item-conv-1')).toBeVisible()

        fireEvent.click(screen.getByTestId('conv-history-projects-heading'))

        expect(screen.getByTestId('conv-history-project-proj-1')).not.toBeVisible()
        // Chats is untouched: still expanded, its rows still showing
        expect(screen.getByTestId('conv-history-history-heading')).toHaveAttribute('aria-expanded', 'true')
        expect(screen.getByTestId('conv-history-item-conv-1')).toBeVisible()
    })

    test('patches title of existing item when conversationTitle changes', async () => {
        // Start with no title
        setupMocks({ conversationId: 'conv-2', conversationTitle: null })

        const { rerender } = render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('conv-history-item-conv-2')).toBeInTheDocument()
        })

        // conv-2 originally had no title — shows conversationId as fallback
        expect(screen.getByText('conv-2')).toBeInTheDocument()

        // Simulate title arriving
        ;(useConversation as jest.Mock).mockReturnValue({
            conversationId: 'conv-2',
            conversationTitle: 'Updated Title',
        })
        rerender(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByText('Updated Title')).toBeInTheDocument()
        })
    })

    test('prepends new conversation to list when not already present', async () => {
        // Start with no title (title arrives after fetch)
        setupMocks({ conversationId: 'conv-new', conversationTitle: null })

        const { rerender } = render(<ConversationHistoryComponent />)

        // Wait for initial fetch to populate items
        await waitFor(() => {
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
        })

        // Simulate title being generated for the new conversation
        ;(useConversation as jest.Mock).mockReturnValue({
            conversationId: 'conv-new',
            conversationTitle: 'Brand New',
        })
        rerender(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('conv-history-item-conv-new')).toBeInTheDocument()
        })
        expect(screen.getByText('Brand New')).toBeInTheDocument()
    })

    test('does not update items when conversationTitle is null', async () => {
        setupMocks({ conversationId: 'conv-1', conversationTitle: null })

        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
        })

        // Title should remain as-is from the fetched data
        expect(screen.getByText('First Chat')).toBeInTheDocument()
    })

    test('does not update items when conversationId is empty', async () => {
        setupMocks({ conversationId: '', conversationTitle: 'Some Title' })

        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
        })

        // No new item should have been prepended
        expect(screen.queryByText('Some Title')).not.toBeInTheDocument()
    })

    test('deletes a conversation after the user confirms', async () => {
        ;(deleteConversation as jest.Mock).mockResolvedValue(undefined)

        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
        })

        openRowMenu('conv-1')
        fireEvent.click(screen.getByTestId('conv-delete-btn-conv-1'))
        fireEvent.click(screen.getByTestId('delete-conversation-confirm'))

        await waitFor(() => {
            expect(deleteConversation).toHaveBeenCalledWith('mock-token', 'conv-1')
        })

        // Wait for it to be removed from the list
        await waitFor(() => {
            expect(screen.queryByTestId('conv-history-item-conv-1')).not.toBeInTheDocument()
        })
    })

    test('navigates to /chat if the deleted conversation is the active one', async () => {
        setupMocks({ conversationId: 'conv-1', conversationTitle: null, activeId: 'conv-1' })
        ;(deleteConversation as jest.Mock).mockResolvedValue(undefined)

        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
        })

        openRowMenu('conv-1')
        fireEvent.click(screen.getByTestId('conv-delete-btn-conv-1'))
        fireEvent.click(screen.getByTestId('delete-conversation-confirm'))

        await waitFor(() => {
            expect(deleteConversation).toHaveBeenCalledWith('mock-token', 'conv-1')
        })

        await waitFor(() => {
            expect(mockNavigate).toHaveBeenCalledWith('/chat')
        })
    })

    test('does not navigate away if the deleted conversation is not the active one', async () => {
        setupMocks({ conversationId: 'conv-2', conversationTitle: null, activeId: 'conv-2' })
        ;(deleteConversation as jest.Mock).mockResolvedValue(undefined)
        // Chat's link would still come back to it
        sessionStorage.setItem('unbiase:lastConversationPath:chat', '/chat/conv-1')
        sessionStorage.setItem('unbiase:lastConversationPath:build', '/build/b-1')

        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
        })

        openRowMenu('conv-1')
        fireEvent.click(screen.getByTestId('conv-delete-btn-conv-1'))
        fireEvent.click(screen.getByTestId('delete-conversation-confirm'))

        await waitFor(() => {
            expect(deleteConversation).toHaveBeenCalledWith('mock-token', 'conv-1')
        })

        await waitFor(() => {
            expect(screen.queryByTestId('conv-history-item-conv-1')).not.toBeInTheDocument()
        })

        expect(mockNavigate).not.toHaveBeenCalledWith('/')
        expect(sessionStorage.getItem('unbiase:lastConversationPath:chat')).toBeNull()
        expect(sessionStorage.getItem('unbiase:lastConversationPath:build')).toBe('/build/b-1')
    })

    test('nothing is deleted until the user confirms, and cancel closes the dialog', async () => {
        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
        })

        openRowMenu('conv-1')
        fireEvent.click(screen.getByTestId('conv-delete-btn-conv-1'))
        expect(screen.getByTestId('delete-conversation')).toHaveTextContent("It's deleted for good")
        expect(deleteConversation).not.toHaveBeenCalled()

        fireEvent.click(screen.getByTestId('delete-conversation-cancel'))

        expect(screen.queryByTestId('delete-conversation')).not.toBeInTheDocument()
        expect(deleteConversation).not.toHaveBeenCalled()
        expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
    })

    test('a failed delete keeps the conversation and the dialog, and says so', async () => {
        ;(deleteConversation as jest.Mock).mockRejectedValue(new Error('Failed to delete conversation: Bad Gateway'))
        sessionStorage.setItem('unbiase:lastConversationPath:chat', '/chat/conv-1')

        render(<ConversationHistoryComponent />)

        await waitFor(() => {
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
        })

        openRowMenu('conv-1')
        fireEvent.click(screen.getByTestId('conv-delete-btn-conv-1'))
        fireEvent.click(screen.getByTestId('delete-conversation-confirm'))

        await waitFor(() => {
            expect(screen.getByRole('alert')).toHaveTextContent("Couldn't delete the conversation")
        })
        expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
        expect(mockNavigate).not.toHaveBeenCalledWith('/chat')
        expect(sessionStorage.getItem('unbiase:lastConversationPath:chat')).toBe('/chat/conv-1')
    })

    describe('pinned conversations', () => {
        test('renders Pinned section first and excludes pinned items from date groups', async () => {
            mockGetPinnedConversations.mockResolvedValue({
                conversations: [
                    { conversationId: 'conv-1', title: 'First Chat', createdAt: null, updatedAt: null, pinnedAt: '2026-08-30T00:00:00Z' },
                ],
            })

            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByText('Pinned')).toBeInTheDocument()
            })

            // conv-1 appears exactly once (in the Pinned group), conv-2 stays in Recents
            expect(screen.getAllByTestId('conv-history-item-conv-1')).toHaveLength(1)
            openRowMenu('conv-1')
            expect(screen.getByTestId('conv-unpin-btn-conv-1')).toHaveTextContent('Unpin')
            fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
            openRowMenu('conv-2')
            expect(screen.getByTestId('conv-pin-btn-conv-2')).toHaveTextContent(/^Pin$/)
            fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
            // Pinned group renders before the date groups
            const pinnedHeader = screen.getByText('Pinned')
            const item = screen.getByTestId('conv-history-item-conv-2')
            expect(pinnedHeader.compareDocumentPosition(item)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)

            // Pinned and Recents share the Chats card's one list
            const scrollList = screen.getByTestId('history-scroll-list')
            expect(within(scrollList).getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
            expect(within(scrollList).getByTestId('conv-history-item-conv-2')).toBeInTheDocument()
        })

        test('pinning moves the item to Pinned and shows a toast', async () => {
            ;(pinConversation as jest.Mock).mockResolvedValue(undefined)

            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
            })

            openRowMenu('conv-1')
            fireEvent.click(screen.getByTestId('conv-pin-btn-conv-1'))

            await waitFor(() => {
                expect(pinConversation).toHaveBeenCalledWith('mock-token', 'conv-1')
            })
            await waitFor(() => {
                expect(mockShowToast).toHaveBeenCalledWith('Conversation pinned')
            })

            expect(screen.getByText('Pinned')).toBeInTheDocument()
            // Now in the Pinned section: its menu offers Unpin instead of Pin
            openRowMenu('conv-1')
            expect(screen.getByTestId('conv-unpin-btn-conv-1')).toBeInTheDocument()
            expect(screen.queryByTestId('conv-pin-btn-conv-1')).not.toBeInTheDocument()
            expect(screen.getAllByTestId('conv-history-item-conv-1')).toHaveLength(1)
        })

        test('failed pin reverts the optimistic move and shows an error toast', async () => {
            ;(pinConversation as jest.Mock).mockRejectedValue(new Error('nope'))

            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
            })

            openRowMenu('conv-1')
            fireEvent.click(screen.getByTestId('conv-pin-btn-conv-1'))

            await waitFor(() => {
                expect(mockShowToast).toHaveBeenCalledWith('Failed to pin conversation')
            })

            expect(screen.queryByText('Pinned')).not.toBeInTheDocument()
            openRowMenu('conv-1')
            expect(screen.getByTestId('conv-pin-btn-conv-1')).toBeInTheDocument()
        })

        test('a pin that an unpin took the place of ends unpinned, without a word of the pin (UA-851)', async () => {
            let giveUp = () => {}
            ;(pinConversation as jest.Mock).mockReturnValue(new Promise((_resolve, reject) => { giveUp = () => reject(new ChangeReplacedError()) }))
            ;(unpinConversation as jest.Mock).mockResolvedValue(undefined)
            render(<ConversationHistoryComponent />)
            await waitFor(() => expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument())
            openRowMenu('conv-1')
            fireEvent.click(screen.getByTestId('conv-pin-btn-conv-1'))
            openRowMenu('conv-1')
            fireEvent.click(screen.getByTestId('conv-unpin-btn-conv-1'))
            await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Conversation unpinned'))
            await act(async () => { giveUp() })
            expect(mockShowToast).toHaveBeenCalledTimes(1)
            expect(screen.queryByText('Pinned')).not.toBeInTheDocument()
        })

        test('unpinning returns the item to the date groups and shows a toast', async () => {
            mockGetPinnedConversations.mockResolvedValue({
                conversations: [
                    { conversationId: 'conv-9', title: 'Pinned Chat', createdAt: null, updatedAt: null, pinnedAt: '2026-08-30T00:00:00Z' },
                ],
            })
            ;(unpinConversation as jest.Mock).mockResolvedValue(undefined)

            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByTestId('conv-history-item-conv-9')).toBeInTheDocument()
            })

            openRowMenu('conv-9')
            fireEvent.click(screen.getByTestId('conv-unpin-btn-conv-9'))

            await waitFor(() => {
                expect(unpinConversation).toHaveBeenCalledWith('mock-token', 'conv-9')
            })
            await waitFor(() => {
                expect(mockShowToast).toHaveBeenCalledWith('Conversation unpinned')
            })

            // Pinned section disappears; conv-9 (not in the loaded pages) was
            // inserted into the date-grouped list
            expect(screen.queryByText('Pinned')).not.toBeInTheDocument()
            expect(screen.getByTestId('conv-history-item-conv-9')).toBeInTheDocument()
            openRowMenu('conv-9')
            expect(screen.getByTestId('conv-pin-btn-conv-9')).toBeInTheDocument()
        })

        test('deleting a pinned conversation removes it from the Pinned section', async () => {
            mockGetPinnedConversations.mockResolvedValue({
                conversations: [
                    { conversationId: 'conv-1', title: 'First Chat', createdAt: null, updatedAt: null, pinnedAt: '2026-08-30T00:00:00Z' },
                ],
            })
            ;(deleteConversation as jest.Mock).mockResolvedValue(undefined)

            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByText('Pinned')).toBeInTheDocument()
            })

            openRowMenu('conv-1')
        fireEvent.click(screen.getByTestId('conv-delete-btn-conv-1'))
            fireEvent.click(screen.getByTestId('delete-conversation-confirm'))

            await waitFor(() => {
                expect(deleteConversation).toHaveBeenCalledWith('mock-token', 'conv-1')
            })
            await waitFor(() => {
                expect(screen.queryByText('Pinned')).not.toBeInTheDocument()
            })
            expect(screen.queryByTestId('conv-history-item-conv-1')).not.toBeInTheDocument()
        })

        test('a failed pinned fetch does not break the history list', async () => {
            mockGetPinnedConversations.mockRejectedValue(new Error('boom'))

            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
            })
            expect(screen.queryByText('Pinned')).not.toBeInTheDocument()
        })

        describe('more pins than one server page', () => {
            const pinnedAt = (day: number) => `2026-08-${String(day).padStart(2, '0')}T00:00:00Z`
            const pinsPage1 = [
                { conversationId: 'pin-1', title: 'Pin 1', createdAt: null, updatedAt: null, pinnedAt: pinnedAt(30) },
                { conversationId: 'pin-2', title: 'Pin 2', createdAt: null, updatedAt: null, pinnedAt: pinnedAt(29) },
            ]
            const pinsPage2 = [
                { conversationId: 'pin-3', title: 'Pin 3', createdAt: null, updatedAt: null, pinnedAt: pinnedAt(28) },
            ]
            const pinnedRows = () =>
                within(screen.getByTestId('history-scroll-list'))
                    .getAllByTestId(/^conv-history-item-pin-\d$/)
                    .map(row => row.getAttribute('data-testid'))

            test('a two-page pinned answer shows every pin, in order, under Pinned', async () => {
                mockGetPinnedConversations
                    .mockResolvedValueOnce({ conversations: pinsPage1, lastEvaluatedKey: 'pins-page-2' })
                    .mockResolvedValueOnce({ conversations: pinsPage2, lastEvaluatedKey: null })
                mockGetCustomerConversations.mockResolvedValue({
                    conversations: [...pinsPage1, ...pinsPage2, ...defaultConversations],
                    lastEvaluatedKey: null,
                })

                render(<ConversationHistoryComponent />)

                await screen.findByTestId('conv-history-item-pin-3')
                expect(mockGetPinnedConversations).toHaveBeenCalledTimes(2)
                expect(mockGetPinnedConversations).toHaveBeenNthCalledWith(1, 'mock-token', 'chat', null)
                expect(mockGetPinnedConversations).toHaveBeenNthCalledWith(2, 'mock-token', 'chat', 'pins-page-2')
                expect(pinnedRows()).toEqual(['conv-history-item-pin-1', 'conv-history-item-pin-2', 'conv-history-item-pin-3'])
                // Each pin renders once, in Pinned: none fell through to Recents
                const pinnedHeader = screen.getByText('Pinned')
                const recentsHeader = screen.getByText('Recents')
                for (const id of ['pin-1', 'pin-2', 'pin-3']) {
                    const row = screen.getByTestId(`conv-history-item-${id}`)
                    expect(pinnedHeader.compareDocumentPosition(row)).toBe(Node.DOCUMENT_POSITION_FOLLOWING)
                    expect(recentsHeader.compareDocumentPosition(row)).toBe(Node.DOCUMENT_POSITION_PRECEDING)
                }
                expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
            })

            test('pins that fit in one page take one request', async () => {
                mockGetPinnedConversations.mockResolvedValue({ conversations: pinsPage1, lastEvaluatedKey: null })

                render(<ConversationHistoryComponent />)

                await screen.findByTestId('conv-history-item-pin-2')
                await act(async () => {})
                expect(mockGetPinnedConversations).toHaveBeenCalledTimes(1)
            })

            test('a failed later page keeps the pins already on screen', async () => {
                saveHistoryCache('cust-1', 'chat', {
                    items: defaultConversations, pinned: [...pinsPage1, ...pinsPage2], lastKey: null, hasMore: false, projects: [], projectItems: {},
                })
                mockGetPinnedConversations
                    .mockResolvedValueOnce({ conversations: pinsPage1, lastEvaluatedKey: 'pins-page-2' })
                    .mockRejectedValueOnce(new Error('boom'))

                render(<ConversationHistoryComponent />)

                await screen.findByTestId('conv-history-item-conv-1')
                await waitFor(() => expect(mockGetPinnedConversations).toHaveBeenCalledTimes(2))
                await act(async () => {})
                expect(pinnedRows()).toEqual(['conv-history-item-pin-1', 'conv-history-item-pin-2', 'conv-history-item-pin-3'])
                expect(screen.getByText('Pinned')).toBeInTheDocument()
            })

            test('a pin made while the pages were on their way stays pinned', async () => {
                const page2 = deferred<{ conversations: object[]; lastEvaluatedKey: string | null }>()
                mockGetPinnedConversations
                    .mockResolvedValueOnce({ conversations: pinsPage1, lastEvaluatedKey: 'pins-page-2' })
                    .mockReturnValueOnce(page2.promise)
                ;(pinConversation as jest.Mock).mockResolvedValue(undefined)

                render(<ConversationHistoryComponent />)

                await screen.findByTestId('conv-history-item-conv-1')
                await waitFor(() => expect(mockGetPinnedConversations).toHaveBeenCalledTimes(2))
                openRowMenu('conv-1')
                fireEvent.click(screen.getByTestId('conv-pin-btn-conv-1'))
                await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Conversation pinned'))

                // The second page answers after the pin was confirmed; the list
                // as a whole was requested before it
                await act(async () => { page2.resolve({ conversations: pinsPage2, lastEvaluatedKey: null }) })

                expect(pinnedRows()).toEqual(['conv-history-item-pin-1', 'conv-history-item-pin-2', 'conv-history-item-pin-3'])
                openRowMenu('conv-1')
                expect(screen.getByTestId('conv-unpin-btn-conv-1')).toBeInTheDocument()
                fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
                expect(screen.getAllByTestId('conv-history-item-conv-1')).toHaveLength(1)
            })
        })
    })

    describe('a pin or unpin made while a list is on its way', () => {
        type Page = { conversations: object[]; lastEvaluatedKey?: string | null }
        const pinnedConv9 = { conversationId: 'conv-9', title: 'Pinned Chat', createdAt: null, updatedAt: null, pinnedAt: '2026-08-30T00:00:00Z' }

        const isPinned = (conversationId: string) => {
            openRowMenu(conversationId)
            const pinned = !!screen.queryByTestId(`conv-unpin-btn-${conversationId}`)
            fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
            return pinned
        }
        const togglePin = (conversationId: string) => {
            openRowMenu(conversationId)
            fireEvent.click(
                screen.queryByTestId(`conv-unpin-btn-${conversationId}`) ?? screen.getByTestId(`conv-pin-btn-${conversationId}`)
            )
        }

        test.each([
            { space: 'chat', answers: 'before', order: ['list', 'pin'] },
            { space: 'chat', answers: 'after', order: ['pin', 'list'] },
            { space: 'build', answers: 'before', order: ['list', 'pin'] },
            { space: 'build', answers: 'after', order: ['pin', 'list'] },
        ] as const)('$space: a pinned list requested before a pin and answering $answers the server confirms it keeps the pin', async ({ space, order }) => {
            mockPathname = `/${space}`
            const list = deferred<Page>()
            const pinCall = deferred<void>()
            mockGetPinnedConversations.mockReturnValue(list.promise)
            ;(pinConversation as jest.Mock).mockReturnValue(pinCall.promise)

            render(<ConversationHistoryComponent />)
            await screen.findByTestId('conv-history-item-conv-1')
            expect(mockGetPinnedConversations).toHaveBeenCalledWith('mock-token', space, null)

            togglePin('conv-1')
            await waitFor(() => expect(pinConversation).toHaveBeenCalledWith('mock-token', 'conv-1'))
            expect(screen.getByText('Pinned')).toBeInTheDocument()

            // The list was read before the pin reached the server
            const answer = { list: () => list.resolve({ conversations: [] }), pin: () => pinCall.resolve() }
            for (const step of order) {
                await act(async () => { answer[step]() })
            }

            expect(mockShowToast).toHaveBeenCalledWith('Conversation pinned')
            expect(screen.getByText('Pinned')).toBeInTheDocument()
            expect(isPinned('conv-1')).toBe(true)
            expect(screen.getAllByTestId('conv-history-item-conv-1')).toHaveLength(1)
            // The space's own cache keeps the pin; the other space's has nothing
            await waitFor(() => expect(loadHistoryCache('cust-1', space)?.pinned.map(c => c.conversationId)).toEqual(['conv-1']))
            expect(loadHistoryCache('cust-1', space === 'chat' ? 'build' : 'chat')).toBeNull()
        })

        test('a pinned list requested before an unpin keeps it unpinned', async () => {
            saveHistoryCache('cust-1', 'chat', {
                items: defaultConversations, pinned: [pinnedConv9], lastKey: null, hasMore: false, projects: [], projectItems: {},
            })
            const list = deferred<Page>()
            mockGetPinnedConversations.mockReturnValue(list.promise)
            ;(unpinConversation as jest.Mock).mockResolvedValue(undefined)

            // The cached list paints at once while its refresh is on its way
            render(<ConversationHistoryComponent />)
            await screen.findByTestId('conv-history-item-conv-9')
            togglePin('conv-9')
            await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Conversation unpinned'))

            // The list was read before the unpin reached the server
            await act(async () => { list.resolve({ conversations: [pinnedConv9] }) })

            expect(screen.queryByText('Pinned')).not.toBeInTheDocument()
            expect(isPinned('conv-9')).toBe(false)
            await waitFor(() => expect(loadHistoryCache('cust-1', 'chat')?.pinned).toEqual([]))
        })

        test('a refused pin still comes undone after a list that answered while it was on its way', async () => {
            const list = deferred<Page>()
            const pinCall = deferred<void>()
            mockGetPinnedConversations.mockReturnValue(list.promise)
            ;(pinConversation as jest.Mock).mockReturnValue(pinCall.promise)

            render(<ConversationHistoryComponent />)
            await screen.findByTestId('conv-history-item-conv-1')
            togglePin('conv-1')
            await waitFor(() => expect(pinConversation).toHaveBeenCalled())

            await act(async () => { list.resolve({ conversations: [] }) })
            expect(screen.getByText('Pinned')).toBeInTheDocument()

            await act(async () => { pinCall.reject(new Error('nope')) })
            expect(mockShowToast).toHaveBeenCalledWith('Failed to pin conversation')
            expect(screen.queryByText('Pinned')).not.toBeInTheDocument()
            expect(isPinned('conv-1')).toBe(false)

            // Nothing of the refused pin is laid over the next list
            mockGetPinnedConversations.mockResolvedValue({ conversations: [] })
            act(() => { window.dispatchEvent(new CustomEvent(CONVERSATION_LIST_CHANGED_EVENT)) })
            await waitFor(() => expect(mockGetPinnedConversations).toHaveBeenCalledTimes(2))
            await act(async () => {})
            expect(screen.queryByText('Pinned')).not.toBeInTheDocument()
        })

        test('pinned then unpinned at once: the unpin stands over a list read between them', async () => {
            const list = deferred<Page>()
            const pinCall = deferred<void>()
            const unpinCall = deferred<void>()
            mockGetPinnedConversations.mockReturnValue(list.promise)
            ;(pinConversation as jest.Mock).mockReturnValue(pinCall.promise)
            ;(unpinConversation as jest.Mock).mockReturnValue(unpinCall.promise)

            render(<ConversationHistoryComponent />)
            await screen.findByTestId('conv-history-item-conv-1')
            togglePin('conv-1')
            togglePin('conv-1')
            await waitFor(() => expect(unpinConversation).toHaveBeenCalledWith('mock-token', 'conv-1'))

            // Read after the pin landed, before the unpin did
            await act(async () => {
                list.resolve({ conversations: [{ ...defaultConversations[0], pinnedAt: '2026-12-21T00:00:00Z' }] })
            })
            expect(isPinned('conv-1')).toBe(false)

            await act(async () => { pinCall.resolve() })
            await act(async () => { unpinCall.resolve() })
            expect(screen.queryByText('Pinned')).not.toBeInTheDocument()
            expect(isPinned('conv-1')).toBe(false)
        })

        // Refusing the pin first leaves the later unpin standing; refusing the
        // unpin first goes back to the pin, still on its way
        test.each([
            { first: 'pin', then: 'unpin', pinnedBetween: false },
            { first: 'unpin', then: 'pin', pinnedBetween: true },
        ] as const)('pinned then unpinned at once, both refused, the $first first: it ends unpinned as it began', async ({ first, then, pinnedBetween }) => {
            const calls = { pin: deferred<void>(), unpin: deferred<void>() }
            ;(pinConversation as jest.Mock).mockReturnValue(calls.pin.promise)
            ;(unpinConversation as jest.Mock).mockReturnValue(calls.unpin.promise)

            render(<ConversationHistoryComponent />)
            await screen.findByTestId('conv-history-item-conv-1')
            togglePin('conv-1')
            togglePin('conv-1')
            await waitFor(() => expect(unpinConversation).toHaveBeenCalled())

            await act(async () => { calls[first].reject(new Error('nope')) })
            expect(isPinned('conv-1')).toBe(pinnedBetween)
            await act(async () => { calls[then].reject(new Error('nope')) })

            expect(screen.queryByText('Pinned')).not.toBeInTheDocument()
            expect(isPinned('conv-1')).toBe(false)
        })

        test("a project's members requested before a pin keep it in the project's Pinned", async () => {
            const project = { projectId: 'proj-1', name: 'Project One', createdAt: '', updatedAt: '' }
            const member = { conversationId: 'conv-p1', title: 'Project chat 1', createdAt: null, updatedAt: null, projectId: 'proj-1', projectName: 'Project One' }
            saveHistoryCache('cust-1', 'chat', {
                items: [member, ...defaultConversations], pinned: [], lastKey: null, hasMore: false,
                projects: [project], projectItems: { 'proj-1': [member] },
            })
            setExpandedProject('proj-1', true)
            mockGetProjects.mockResolvedValue({ projects: [project] })
            const members = deferred<Page>()
            mockGetProjectConversations.mockReturnValue(members.promise)
            ;(pinConversation as jest.Mock).mockResolvedValue(undefined)

            render(<ConversationHistoryComponent />)
            await screen.findByTestId('conv-history-item-conv-p1')
            await waitFor(() => expect(mockGetProjectConversations).toHaveBeenCalledWith('mock-token', 'proj-1', 50, null, 'chat'))
            togglePin('conv-p1')
            await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Conversation pinned'))

            // The members were read before the pin reached the server
            await act(async () => { members.resolve({ conversations: [member], lastEvaluatedKey: null }) })

            expect(isPinned('conv-p1')).toBe(true)
            expect(screen.getByText('Pinned')).toBeInTheDocument()
            expect(screen.queryByText('Recent')).not.toBeInTheDocument()
        })

        test('a pinned list requested once the pin has settled is trusted again', async () => {
            ;(pinConversation as jest.Mock).mockResolvedValue(undefined)

            render(<ConversationHistoryComponent />)
            await screen.findByTestId('conv-history-item-conv-1')
            togglePin('conv-1')
            await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Conversation pinned'))

            // Right after the pin the server's pinned index may still lack it
            act(() => { window.dispatchEvent(new CustomEvent(CONVERSATION_LIST_CHANGED_EVENT)) })
            await waitFor(() => expect(mockGetPinnedConversations).toHaveBeenCalledTimes(2))
            await act(async () => {})
            expect(isPinned('conv-1')).toBe(true)

            // Later, a list without it means it was unpinned elsewhere
            const realNow = Date.now
            const clock = jest.spyOn(Date, 'now').mockImplementation(() => realNow() + 60_000)
            try {
                act(() => { window.dispatchEvent(new CustomEvent(CONVERSATION_LIST_CHANGED_EVENT)) })
                await waitFor(() => expect(screen.queryByText('Pinned')).not.toBeInTheDocument())
                expect(isPinned('conv-1')).toBe(false)
            } finally {
                clock.mockRestore()
            }
        })
    })

    describe('projects section', () => {
        const projectConversations = [
            { conversationId: 'conv-p1', title: 'Project chat 1', createdAt: null, updatedAt: null, projectId: 'proj-1', projectName: 'Project One' },
            { conversationId: 'conv-p2', title: 'Project chat 2', createdAt: null, updatedAt: null, projectId: 'proj-1', projectName: 'Project One' },
        ]

        test('groups project conversations under a collapsible project entry', async () => {
            mockGetProjects.mockResolvedValue({
                projects: [
                    { projectId: 'proj-1', name: 'Project One', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' },
                ],
            })
            mockGetCustomerConversations.mockResolvedValue({
                conversations: [...projectConversations, ...defaultConversations],
                lastEvaluatedKey: null,
            })
            // Members come from the project's own endpoint (projectIndex-backed),
            // fetched lazily when the project expands — never derived from the
            // recents/pinned pages
            mockGetProjectConversations.mockResolvedValue({
                conversations: [
                    { conversationId: 'conv-p3', title: 'Pinned project chat', createdAt: null, updatedAt: null, pinnedAt: '2026-08-30T00:00:00Z', projectId: 'proj-1' },
                    ...projectConversations,
                ],
                lastEvaluatedKey: null,
            })

            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByText('Projects')).toBeInTheDocument()
            })

            // The project renders as a collapsed row named after the project;
            // nothing is fetched for it and nothing shows until it is expanded
            const projectRow = screen.getByTestId('conv-history-project-proj-1')
            expect(projectRow).toHaveAttribute('aria-expanded', 'false')
            expect(mockGetProjectConversations).not.toHaveBeenCalled()
            expect(screen.getByText('Project One')).toBeInTheDocument()
            expect(screen.queryByTestId('conv-history-item-conv-p1')).not.toBeInTheDocument()
            // Non-project conversations stay in the global Recents section;
            // assigned ones are excluded from it (they render in their project)
            expect(screen.getByText('Recents')).toBeInTheDocument()
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
            expect(screen.queryByText('Pinned')).not.toBeInTheDocument()

            fireEvent.click(projectRow)

            expect(projectRow).toHaveAttribute('aria-expanded', 'true')
            // Expanding fires the lazy members fetch; subsections fill in
            await waitFor(() => {
                expect(mockGetProjectConversations).toHaveBeenCalledWith('mock-token', 'proj-1', 50, null, 'chat')
            })
            expect(await screen.findByTestId('conv-history-item-conv-p3')).toBeInTheDocument()
            expect(screen.getByText('Pinned')).toBeInTheDocument()
            expect(screen.getByText('Recent')).toBeInTheDocument()
            expect(screen.getByTestId('conv-history-item-conv-p1')).toBeInTheDocument()
            expect(screen.getByTestId('conv-history-item-conv-p2')).toBeInTheDocument()
        })

        test('project holding the active conversation starts expanded with its members loaded', async () => {
            setupMocks({ activeId: 'conv-p1' })
            mockGetProjects.mockResolvedValue({
                projects: [
                    { projectId: 'proj-1', name: 'Project One', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' },
                ],
            })
            mockGetCustomerConversations.mockResolvedValue({
                conversations: [...projectConversations, ...defaultConversations],
                lastEvaluatedKey: null,
            })
            mockGetProjectConversations.mockResolvedValue({
                conversations: projectConversations,
                lastEvaluatedKey: null,
            })

            render(<ConversationHistoryComponent />)

            // The active conversation's project auto-expands and auto-loads
            // without any user toggle (deep link / refresh case)
            await waitFor(() => {
                expect(screen.getByTestId('conv-history-item-conv-p1')).toBeInTheDocument()
            })
            expect(screen.getByTestId('conv-history-project-proj-1')).toHaveAttribute('aria-expanded', 'true')
            expect(mockGetProjectConversations).toHaveBeenCalledWith('mock-token', 'proj-1', 50, null, 'chat')
        })

        test('an expanded project loads all its pages, with no Load more row', async () => {
            setupMocks({ activeId: 'conv-p1' })
            mockGetProjects.mockResolvedValue({
                projects: [
                    { projectId: 'proj-1', name: 'Project One', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' },
                ],
            })
            mockGetCustomerConversations.mockResolvedValue({
                conversations: [...projectConversations, ...defaultConversations],
                lastEvaluatedKey: null,
            })
            const older = { ...projectConversations[0], conversationId: 'conv-p-old', title: 'Older project chat' }
            mockGetProjectConversations
                .mockResolvedValueOnce({ conversations: projectConversations, lastEvaluatedKey: 'proj-page2' })
                .mockResolvedValueOnce({ conversations: [older], lastEvaluatedKey: null })

            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByTestId('conv-history-item-conv-p-old')).toBeInTheDocument()
            })
            expect(mockGetProjectConversations).toHaveBeenNthCalledWith(1, 'mock-token', 'proj-1', 50, null, 'chat')
            expect(mockGetProjectConversations).toHaveBeenNthCalledWith(2, 'mock-token', 'proj-1', 50, 'proj-page2', 'chat')
            expect(screen.getByTestId('conv-history-item-conv-p1')).toBeInTheDocument()
            expect(screen.queryByText('Load more')).not.toBeInTheDocument()
        })

        test('Projects section renders above the global Pinned and Recents sections', async () => {
            mockGetCustomerConversations.mockResolvedValue({
                conversations: [...projectConversations, ...defaultConversations],
                lastEvaluatedKey: null,
            })
            mockGetPinnedConversations.mockResolvedValue({
                conversations: [
                    { conversationId: 'conv-g1', title: 'Globally pinned', createdAt: null, updatedAt: null, pinnedAt: '2026-08-30T00:00:00Z' },
                ],
            })

            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByText('Projects')).toBeInTheDocument()
            })

            const projectsHeading = screen.getByText('Projects')
            const pinnedHeading = screen.getByText('Pinned')
            const recentsHeading = screen.getByText('Recents')
            expect(
                projectsHeading.compareDocumentPosition(pinnedHeading) & Node.DOCUMENT_POSITION_FOLLOWING
            ).toBeTruthy()
            expect(
                pinnedHeading.compareDocumentPosition(recentsHeading) & Node.DOCUMENT_POSITION_FOLLOWING
            ).toBeTruthy()
        })

        test('Projects header shows the create control even when nothing is grouped', async () => {
            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByText('Recents')).toBeInTheDocument()
            })
            expect(screen.getByText('Projects')).toBeInTheDocument()
            // The create control is a header icon button with a tooltip
            const createBtn = screen.getByTestId('conv-history-new-project')
            expect(createBtn).toHaveAttribute('aria-label', 'New project')
            fireEvent.mouseEnter(createBtn.parentElement!)
            expect(screen.getByRole('tooltip')).toHaveTextContent('New project')
            fireEvent.mouseLeave(createBtn.parentElement!)
        })

        test('an unloaded project is expandable; expanding an empty one settles chevron-less', async () => {
            mockGetProjects.mockResolvedValue({
                projects: [
                    { projectId: 'proj-9', name: 'Empty One', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' },
                ],
            })

            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByTestId('conv-history-project-proj-9')).toBeInTheDocument()
            })
            expect(screen.getByText('Empty One')).toBeInTheDocument()
            // Members are unknown until fetched, so the row must be expandable
            // (expanding is what triggers the lazy fetch)
            const row = screen.getByTestId('conv-history-project-proj-9')
            expect(row).toHaveAttribute('aria-expanded', 'false')
            expect(mockGetProjectConversations).not.toHaveBeenCalled()

            fireEvent.click(row)

            await waitFor(() => {
                expect(mockGetProjectConversations).toHaveBeenCalledWith('mock-token', 'proj-9', 50, null, 'chat')
            })
            // Fetched and genuinely empty: the subsections vanish and the row
            // settles into the chevron-less empty-project rendering
            await waitFor(() => {
                expect(screen.getByTestId('conv-history-project-proj-9')).not.toHaveAttribute('aria-expanded')
            })
        })

        test('creates a project from the sidebar', async () => {
            mockCreateProject.mockResolvedValue({
                projectId: 'PRJNEW', name: 'My Research', createdAt: '2026-10-13T00:00:00Z', updatedAt: '2026-10-13T00:00:00Z',
            })

            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByTestId('conv-history-new-project')).toBeInTheDocument()
            })
            fireEvent.click(screen.getByTestId('conv-history-new-project'))

            const nameInput = screen.getByPlaceholderText('Project name')
            fireEvent.change(nameInput, { target: { value: 'My Research' } })
            fireEvent.click(screen.getByTestId('new-project-create-btn'))

            await waitFor(() => {
                expect(createProject).toHaveBeenCalledWith('mock-token', 'My Research', 'chat')
            })
            await waitFor(() => {
                expect(screen.getByTestId('conv-history-project-PRJNEW')).toBeInTheDocument()
            })
            expect(mockShowToast).toHaveBeenCalledWith('Project created')
        })

        test('a move that a newer one took the place of leaves the newer one as it is, without a word (UA-851)', async () => {
            const project = (projectId: string, name: string) => ({ projectId, name, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' })
            mockGetProjects.mockResolvedValue({ projects: [project('proj-1', 'Research'), project('proj-2', 'Travel')] })
            let giveUp = () => {}
            mockAssignToProject
                .mockReturnValueOnce(new Promise((_resolve, reject) => { giveUp = () => reject(new ChangeReplacedError()) }))
                .mockResolvedValue(undefined)
            ;(unassignConversationFromProject as jest.Mock).mockRejectedValue(new ChangeReplacedError())
            render(<ConversationHistoryComponent />)
            await waitFor(() => expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument())
            const move = async (projectId: string) => {
                openRowMenu('conv-1')
                fireEvent.click(screen.getByTestId('conv-move-btn-conv-1'))
                await act(async () => { fireEvent.click(screen.getByTestId(`move-to-project-${projectId}`)) })
            }
            await move('proj-1')
            fireEvent.click(screen.getByTestId('conv-history-project-proj-1'))
            await move('proj-2')
            expect(mockShowToast).toHaveBeenCalledWith('Moved to Travel')
            await act(async () => { giveUp() })
            fireEvent.click(screen.getByTestId('conv-history-project-proj-2'))
            expect(screen.getAllByTestId('conv-history-item-conv-1')).toHaveLength(1)
            fireEvent.click(screen.getByTestId('conv-history-project-proj-2'))
            expect(screen.queryByTestId('conv-history-item-conv-1')).not.toBeInTheDocument()
            fireEvent.click(screen.getByTestId('conv-history-project-proj-2'))

            mockShowToast.mockClear()
            openRowMenu('conv-1')
            fireEvent.click(screen.getByTestId('conv-move-btn-conv-1'))
            await act(async () => { fireEvent.click(screen.getByTestId('remove-from-project-btn')) })
            expect(unassignConversationFromProject).toHaveBeenCalled()
            expect(mockShowToast).not.toHaveBeenCalled()
        })

        describe('a chat moved twice in a row (UA-861)', () => {
            const PLACES = ['proj-0', 'proj-1', 'proj-2', 'proj-3']
            type End = { answer: () => void; replace: () => void; refuse: () => void }
            let ends: End[]

            /** Opens the picker of conv-1, and first the project it is in. */
            const openPicker = async () => {
                for (const id of PLACES) {
                    const row = screen.getByTestId(`conv-history-project-${id}`)
                    if (row.getAttribute('aria-expanded') === 'false') await act(async () => { fireEvent.click(row) })
                }
                openRowMenu('conv-1')
                fireEvent.click(screen.getByTestId('conv-move-btn-conv-1'))
            }
            const move = async (to: string | null) => {
                await openPicker()
                await act(async () => { fireEvent.click(screen.getByTestId(to ? `move-to-project-${to}` : 'remove-from-project-btn')) })
            }

            /** Opens the history with conv-1 in proj-0 and makes [moves] (null: out of its project), none answered yet. */
            const movedTo = async (...moves: (string | null)[]) => {
                ends = []
                const send = () => new Promise<void>((resolve, reject) => {
                    ends.push({ answer: resolve, replace: () => reject(new ChangeReplacedError()), refuse: () => reject(new Error('no')) })
                })
                jest.spyOn(console, 'error').mockImplementation(() => { })
                mockGetProjects.mockResolvedValue({ projects: PLACES.map(id => ({ projectId: id, name: id, createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' })) })
                const conversation = { ...defaultConversations[0], projectId: 'proj-0', projectName: 'proj-0' }
                mockGetCustomerConversations.mockResolvedValue({ conversations: [conversation], lastEvaluatedKey: null })
                mockGetProjectConversations.mockImplementation(async (_t: string, projectId: string) => ({
                    conversations: projectId === 'proj-0' ? [conversation] : [],
                    lastEvaluatedKey: null,
                }))
                mockAssignToProject.mockImplementation(send)
                ;(unassignConversationFromProject as jest.Mock).mockImplementation(send)
                render(<ConversationHistoryComponent />)
                await waitFor(() => expect(screen.getByTestId('conv-history-project-proj-0')).toBeInTheDocument())
                for (const to of moves) await move(to)
            }
            const end = (which: number, how: keyof End) => act(async () => { ends[which][how]() })
            /** The project whose picker entry is the chat's own, null when it is in none. */
            const place = async () => {
                await openPicker()
                const at = PLACES.find(id => (screen.getByTestId(`move-to-project-${id}`) as HTMLButtonElement).disabled)
                return at ?? null
            }

            test('both fail: it is back where it was before them', async () => {
                await movedTo('proj-1', 'proj-2')
                await end(0, 'replace')
                await end(1, 'refuse')
                expect(await place()).toBe('proj-0')
            })

            test('the newer fails first: the same', async () => {
                await movedTo('proj-1', null)
                await end(1, 'refuse')
                expect(await place()).toBe('proj-0')
            })

            test('the first was made and the second fails: it is where the first put it', async () => {
                await movedTo('proj-1', 'proj-2')
                await end(0, 'answer')
                await end(1, 'refuse')
                expect(await place()).toBe('proj-1')
            })

            test('the first is refused while the second is on its way: the second stands', async () => {
                await movedTo('proj-1', 'proj-2')
                await end(0, 'refuse')
                await end(1, 'answer')
                expect(await place()).toBe('proj-2')
            })

            test('an answer that comes after a newer one does not count for where it is', async () => {
                await movedTo('proj-1', 'proj-2', 'proj-3')
                await end(1, 'answer')
                await end(0, 'answer')
                await end(2, 'refuse')
                expect(await place()).toBe('proj-2')
            })

            test('taken out of its project on another device since: a move that fails leaves it out', async () => {
                await movedTo('proj-1')
                await end(0, 'answer')
                mockGetCustomerConversations.mockResolvedValue({ conversations: [defaultConversations[0]], lastEvaluatedKey: null })
                await act(async () => { window.dispatchEvent(new CustomEvent(CONVERSATION_LIST_CHANGED_EVENT)) })
                const chats = within(screen.getByTestId('chats-widget'))
                fireEvent.click(await chats.findByTestId('conv-history-item-conv-1-more'))
                fireEvent.click(screen.getByTestId('conv-move-btn-conv-1'))
                await act(async () => { fireEvent.click(screen.getByTestId('move-to-project-proj-2')) })
                expect(chats.queryByTestId('conv-history-item-conv-1')).not.toBeInTheDocument()
                await end(1, 'refuse')
                expect(chats.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
            })

            test('a move after the others ended starts from where they left it', async () => {
                await movedTo('proj-1')
                await end(0, 'answer')
                await move('proj-2')
                await end(1, 'refuse')
                expect(await place()).toBe('proj-1')
            })
        })

        test('moves a conversation into a project via the picker', async () => {
            mockGetProjects.mockResolvedValue({
                projects: [
                    { projectId: 'proj-1', name: 'Research', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' },
                ],
            })
            mockAssignToProject.mockResolvedValue(undefined)

            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
            })
            openRowMenu('conv-1')
            fireEvent.click(screen.getByTestId('conv-move-btn-conv-1'))
            fireEvent.click(screen.getByTestId('move-to-project-proj-1'))

            await waitFor(() => {
                expect(assignConversationToProject).toHaveBeenCalledWith('mock-token', 'conv-1', 'proj-1')
            })

            // Regrouped optimistically: gone from Recents, inside the
            // (collapsed) project; expanding reveals it
            expect(screen.queryByTestId('conv-history-item-conv-1')).not.toBeInTheDocument()
            fireEvent.click(screen.getByTestId('conv-history-project-proj-1'))
            expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
        })

        // A chat moved into a project is kept in it until the server's
        // projectIndex lists it; what changed meanwhile must show
        describe('a chat moved into a project and changed before the project first loads', () => {
            type Page = { conversations: object[]; lastEvaluatedKey: string | null }

            beforeEach(() => {
                mockGetProjects.mockResolvedValue({
                    projects: [
                        { projectId: 'proj-1', name: 'Research', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' },
                    ],
                })
                mockAssignToProject.mockResolvedValue(undefined)
            })

            // Moves conv-1 into the project and expands it for the first time,
            // leaving its members request on its way
            const moveAndExpand = async () => {
                const members = deferred<Page>()
                mockGetProjectConversations.mockReturnValue(members.promise)
                await screen.findByTestId('conv-history-item-conv-1')
                openRowMenu('conv-1')
                fireEvent.click(screen.getByTestId('conv-move-btn-conv-1'))
                fireEvent.click(screen.getByTestId('move-to-project-proj-1'))
                await waitFor(() => expect(assignConversationToProject).toHaveBeenCalledWith('mock-token', 'conv-1', 'proj-1'))
                fireEvent.click(screen.getByTestId('conv-history-project-proj-1'))
                await waitFor(() => expect(mockGetProjectConversations).toHaveBeenCalledWith('mock-token', 'proj-1', 50, null, 'chat'))
                expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
                return members
            }
            // The server does not list the chat in the project yet
            const answerWithout = (members: ReturnType<typeof deferred<Page>>) =>
                act(async () => { members.resolve({ conversations: [], lastEvaluatedKey: null }) })

            test("pinned meanwhile, it shows under the project's Pinned", async () => {
                ;(pinConversation as jest.Mock).mockResolvedValue(undefined)
                render(<ConversationHistoryComponent />)
                const members = await moveAndExpand()

                openRowMenu('conv-1')
                fireEvent.click(screen.getByTestId('conv-pin-btn-conv-1'))
                await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Conversation pinned'))

                await answerWithout(members)

                expect(screen.getByText('Pinned')).toBeInTheDocument()
                expect(screen.queryByText('Recent')).not.toBeInTheDocument()
                expect(screen.getAllByTestId('conv-history-item-conv-1')).toHaveLength(1)
                openRowMenu('conv-1')
                expect(screen.getByTestId('conv-unpin-btn-conv-1')).toBeInTheDocument()
            })

            test('renamed meanwhile, it shows its new title', async () => {
                setupMocks({ conversationId: 'conv-1' })
                const { rerender } = render(<ConversationHistoryComponent />)
                const members = await moveAndExpand()

                setupMocks({ conversationId: 'conv-1', conversationTitle: 'Renamed chat' })
                rerender(<ConversationHistoryComponent />)
                expect(screen.getByText('Renamed chat')).toBeInTheDocument()

                await answerWithout(members)

                expect(screen.getByTestId('conv-history-item-conv-1')).toHaveTextContent('Renamed chat')
                expect(screen.queryByText('First Chat')).not.toBeInTheDocument()
            })

            test('opened meanwhile, it shows read', async () => {
                mockGetCustomerConversations.mockResolvedValue({
                    conversations: [{ ...defaultConversations[0], unread: true }, defaultConversations[1]],
                    lastEvaluatedKey: null,
                })
                render(<ConversationHistoryComponent />)
                const members = await moveAndExpand()
                expect(within(screen.getByTestId('conv-history-item-conv-1')).getByTestId('conv-history-unread-dot')).toBeInTheDocument()

                fireEvent.click(screen.getByTestId('conv-history-item-conv-1'))
                expect(mockNavigate).toHaveBeenCalledWith('/chat/conv-1')
                expect(screen.queryByTestId('conv-history-unread-dot')).not.toBeInTheDocument()

                await answerWithout(members)

                expect(screen.getByTestId('conv-history-item-conv-1')).toBeInTheDocument()
                expect(screen.queryByTestId('conv-history-unread-dot')).not.toBeInTheDocument()
            })

            test('once the server lists it, its row is the server\'s', async () => {
                render(<ConversationHistoryComponent />)
                const members = await moveAndExpand()

                await act(async () => {
                    members.resolve({
                        conversations: [{ ...defaultConversations[0], title: 'Server title', projectId: 'proj-1', projectName: 'Research' }],
                        lastEvaluatedKey: null,
                    })
                })

                expect(screen.getAllByTestId('conv-history-item-conv-1')).toHaveLength(1)
                expect(screen.getByTestId('conv-history-item-conv-1')).toHaveTextContent('Server title')
            })
        })

        test('removes a conversation from its project via the picker', async () => {
            setupMocks({ activeId: 'conv-p1' })
            mockGetCustomerConversations.mockResolvedValue({
                conversations: [...projectConversations, ...defaultConversations],
                lastEvaluatedKey: null,
            })
            mockGetProjects.mockResolvedValue({
                projects: [
                    { projectId: 'proj-1', name: 'Project One', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' },
                ],
            })
            mockGetProjectConversations.mockResolvedValue({
                conversations: projectConversations,
                lastEvaluatedKey: null,
            })
            mockUnassignFromProject.mockResolvedValue(undefined)

            render(<ConversationHistoryComponent />)

            // Project auto-expands (holds the active conversation)
            await waitFor(() => {
                expect(screen.getByTestId('conv-history-item-conv-p1')).toBeInTheDocument()
            })
            openRowMenu('conv-p1')
            fireEvent.click(screen.getByTestId('conv-move-btn-conv-p1'))

            // Its current project is offered but disabled
            expect(screen.getByTestId('move-to-project-proj-1')).toBeDisabled()
            fireEvent.click(screen.getByTestId('remove-from-project-btn'))

            await waitFor(() => {
                expect(unassignConversationFromProject).toHaveBeenCalledWith('mock-token', 'conv-p1')
            })
            // Back in the global Recents list (project row itself remains)
            expect(screen.getByTestId('conv-history-item-conv-p1')).toBeInTheDocument()
            expect(screen.getByText('Recents')).toBeInTheDocument()
        })

        test('project rows offer a new-conversation action that starts a chat in the project', async () => {
            mockGetProjects.mockResolvedValue({
                projects: [
                    { projectId: 'proj-1', name: 'Research', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' },
                ],
            })

            render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByTestId('conv-history-project-new-conv-proj-1')).toBeInTheDocument()
            })
            const btn = screen.getByTestId('conv-history-project-new-conv-proj-1')
            expect(btn).toHaveAttribute('aria-label', 'New chat in project')
            fireEvent.mouseEnter(btn.parentElement!)
            expect(screen.getByRole('tooltip')).toHaveTextContent('New chat in project')
            fireEvent.mouseLeave(btn.parentElement!)
            // Permanently visible — not a hover-revealed action
            expect(btn.className).not.toContain('hoverReveal')

            fireEvent.click(btn)

            expect(mockStartConversationInProject).toHaveBeenCalledWith('proj-1')
            // The action also triggers the lazy members fetch; the project
            // resolves to genuinely empty and settles chevron-less. The
            // force-expanded state is recorded so the upcoming conversation
            // renders visible once the first message creates it (covered by
            // the born-in-project test below)
            await waitFor(() => {
                expect(mockGetProjectConversations).toHaveBeenCalledWith('mock-token', 'proj-1', 50, null, 'chat')
            })
            await waitFor(() => {
                expect(screen.getByTestId('conv-history-project-proj-1')).not.toHaveAttribute('aria-expanded')
            })
        })

        test('a conversation born in a project groups under it when its title arrives', async () => {
            setupMocks({ conversationId: 'conv-new', conversationTitle: null, pendingProjectId: 'proj-1' })
            mockGetProjects.mockResolvedValue({
                projects: [
                    { projectId: 'proj-1', name: 'Research', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' },
                ],
            })
            // Before the server lists it: opening the project leaves its member page pending
            mockGetProjectConversations.mockReturnValue(new Promise(() => {}))

            const { rerender } = render(<ConversationHistoryComponent />)

            await waitFor(() => {
                expect(screen.getByTestId('conv-history-project-proj-1')).toBeInTheDocument()
            })

            // First message sent: the title generator names the new conversation
            ;(useConversation as jest.Mock).mockReturnValue({
                conversationId: 'conv-new',
                conversationTitle: 'Fresh idea',
                pendingProjectId: 'proj-1',
                startConversationInProject: mockStartConversationInProject,
            })
            rerender(<ConversationHistoryComponent />)

            // It sits inside the (collapsed) project, not in global Recents
            expect(screen.queryByTestId('conv-history-item-conv-new')).not.toBeInTheDocument()
            fireEvent.click(screen.getByTestId('conv-history-project-proj-1'))
            expect(screen.getByTestId('conv-history-item-conv-new')).toBeInTheDocument()
            expect(screen.getAllByTestId('conv-history-item-conv-new')).toHaveLength(1)
        })
    })

    describe('project actions', () => {
        const projectOne = { projectId: 'proj-1', name: 'Startup', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' }
        const member = { conversationId: 'conv-p1', title: 'Investor update', createdAt: null, updatedAt: null, projectId: 'proj-1', projectName: 'Startup' }

        beforeEach(() => {
            mockGetProjects.mockResolvedValue({ projects: [projectOne] })
            mockGetCustomerConversations.mockResolvedValue({
                conversations: [member, ...defaultConversations],
                lastEvaluatedKey: null,
            })
            mockGetProjectConversations.mockResolvedValue({ conversations: [member], lastEvaluatedKey: null })
        })

        const openProjectMenu = async () => {
            await screen.findByTestId('conv-history-project-proj-1')
            fireEvent.click(screen.getByTestId('conv-history-project-proj-1-more'))
        }

        test('a project row has New chat in project in view and Rename and Delete behind More actions', async () => {
            render(<ConversationHistoryComponent />)
            await openProjectMenu()
            expect(screen.getAllByRole('menuitem').map(item => item.textContent)).toEqual([
                'Rename project',
                'Delete project',
            ])
            // No folder glyph next to the project's name
            const row = screen.getByTestId('conv-history-project-proj-1')
            expect(row).toHaveTextContent('Startup')
            expect(row.querySelectorAll('[class*="groupIcon"]')).toHaveLength(0)
        })

        test('renames a project from its menu', async () => {
            ;(renameProject as jest.Mock).mockResolvedValue(undefined)
            render(<ConversationHistoryComponent />)
            await openProjectMenu()
            fireEvent.click(screen.getByTestId('conv-history-project-rename-proj-1'))

            const input = screen.getByTestId('rename-project-name-input')
            expect(input).toHaveValue('Startup')
            const save = screen.getByTestId('rename-project-save-btn')
            // Nothing to save until the name changes, and never a blank name
            expect(save).toBeDisabled()
            fireEvent.change(input, { target: { value: '   ' } })
            expect(save).toBeDisabled()
            fireEvent.change(input, { target: { value: '  Launch  ' } })
            expect(save).toBeEnabled()
            fireEvent.click(save)

            await waitFor(() => {
                expect(renameProject).toHaveBeenCalledWith('mock-token', 'proj-1', 'Launch')
            })
            await waitFor(() => {
                expect(screen.getByTestId('conv-history-project-proj-1')).toHaveTextContent('Launch')
            })
            expect(mockShowToast).toHaveBeenCalledWith('Project renamed')
            expect(screen.queryByTestId('rename-project-name-input')).not.toBeInTheDocument()
        })

        test('a failed rename keeps the dialog and the old name, and says so', async () => {
            ;(renameProject as jest.Mock).mockRejectedValue(new Error('nope'))
            render(<ConversationHistoryComponent />)
            await openProjectMenu()
            fireEvent.click(screen.getByTestId('conv-history-project-rename-proj-1'))
            fireEvent.change(screen.getByTestId('rename-project-name-input'), { target: { value: 'Launch' } })
            fireEvent.click(screen.getByTestId('rename-project-save-btn'))

            await waitFor(() => {
                expect(mockShowToast).toHaveBeenCalledWith('Failed to rename project')
            })
            expect(screen.getByTestId('rename-project-name-input')).toBeInTheDocument()
            expect(screen.getByTestId('conv-history-project-proj-1')).toHaveTextContent('Startup')
        })

        test('deletes a project after the user confirms; its chats return to Recents', async () => {
            ;(deleteProject as jest.Mock).mockResolvedValue(undefined)
            render(<ConversationHistoryComponent />)
            await openProjectMenu()
            // The member lives in its project, not in Recents
            expect(screen.queryByTestId('conv-history-item-conv-p1')).not.toBeInTheDocument()
            fireEvent.click(screen.getByTestId('conv-history-project-delete-proj-1'))

            const dialog = screen.getByTestId('delete-project')
            expect(dialog).toHaveTextContent('“Startup” is deleted')
            expect(dialog).toHaveTextContent('Its chats stay and move back to Chats')
            expect(dialog).toHaveTextContent('Memories that belong only to this project are deleted for good')
            expect(deleteProject).not.toHaveBeenCalled()
            fireEvent.click(screen.getByTestId('delete-project-confirm'))

            await waitFor(() => {
                expect(deleteProject).toHaveBeenCalledWith('mock-token', 'proj-1')
            })
            await waitFor(() => {
                expect(screen.queryByTestId('conv-history-project-proj-1')).not.toBeInTheDocument()
            })
            expect(within(screen.getByTestId('chats-widget')).getByTestId('conv-history-item-conv-p1')).toBeInTheDocument()
            expect(mockShowToast).toHaveBeenCalledWith('Project deleted')
            expect(mockClearPendingProject).not.toHaveBeenCalled()
        })

        test('deleting the project a new chat waits in drops that project from the new chat', async () => {
            setupMocks({ pendingProjectId: 'proj-1' })
            ;(deleteProject as jest.Mock).mockResolvedValue(undefined)
            render(<ConversationHistoryComponent />)
            await openProjectMenu()
            fireEvent.click(screen.getByTestId('conv-history-project-delete-proj-1'))
            fireEvent.click(screen.getByTestId('delete-project-confirm'))
            await waitFor(() => {
                expect(mockClearPendingProject).toHaveBeenCalledTimes(1)
            })
        })

        test('a failed project delete keeps the project and the dialog, and says so', async () => {
            ;(deleteProject as jest.Mock).mockRejectedValue(new Error('boom'))
            render(<ConversationHistoryComponent />)
            await openProjectMenu()
            fireEvent.click(screen.getByTestId('conv-history-project-delete-proj-1'))
            fireEvent.click(screen.getByTestId('delete-project-confirm'))

            await waitFor(() => {
                expect(screen.getByRole('alert')).toHaveTextContent("Couldn't delete the project")
            })
            expect(screen.getByTestId('conv-history-project-proj-1')).toBeInTheDocument()

            fireEvent.click(screen.getByTestId('delete-project-cancel'))
            expect(screen.queryByTestId('delete-project')).not.toBeInTheDocument()
        })

        test('New chat in project closes the mobile menu', async () => {
            const onSelect = jest.fn()
            render(<ConversationHistoryComponent menu onSelect={onSelect} />)
            fireEvent.click(await screen.findByTestId('conv-history-project-new-conv-proj-1'))
            expect(mockStartConversationInProject).toHaveBeenCalledWith('proj-1')
            expect(onSelect).toHaveBeenCalledTimes(1)
            // The project stays open, and its conversations load into it
            expect(await screen.findByTestId('conv-history-item-conv-p1')).toBeInTheDocument()
        })

        test('collapsing Projects hides its rows', async () => {
            render(<ConversationHistoryComponent />)
            const row = await screen.findByTestId('conv-history-project-proj-1')
            const toggle = screen.getByTestId('conv-history-projects-heading')
            fireEvent.mouseEnter(toggle.parentElement!)
            expect(screen.getByRole('tooltip')).toHaveTextContent('Collapse Projects')
            fireEvent.mouseLeave(toggle.parentElement!)

            fireEvent.click(toggle)
            expect(row).not.toBeVisible()
            fireEvent.mouseEnter(toggle.parentElement!)
            expect(screen.getByRole('tooltip')).toHaveTextContent('Expand Projects')
        })
    })

    test('with no projects the Projects card says how to make one', async () => {
        render(<ConversationHistoryComponent />)
        const hint = await screen.findByText(/No projects yet/)
        expect(screen.getByTestId('projects-widget')).toContainElement(hint)
    })

    describe('touch rows in the mobile menu', () => {
        const originalMatchMedia = window.matchMedia

        beforeEach(() => {
            window.matchMedia = jest.fn().mockReturnValue({ matches: true }) as unknown as typeof window.matchMedia
        })

        afterEach(() => {
            window.matchMedia = originalMatchMedia
        })

        test('rows have no More actions button; Pin sits in the right swipe tray, Move and Delete in the left', async () => {
            ;(pinConversation as jest.Mock).mockResolvedValue(undefined)
            render(<ConversationHistoryComponent menu />)
            const row = await screen.findByTestId('conv-history-item-conv-1')
            expect(screen.queryByTestId('conv-history-item-conv-1-more')).not.toBeInTheDocument()

            const swipeRow = row.closest('[class*="swipeRow"]')!
            const leading = swipeRow.querySelector('[data-swipe-tray="leading"]')!
            const trailing = swipeRow.querySelector('[data-swipe-tray="trailing"]')!
            expect(within(leading as HTMLElement).getByTestId('conv-pin-btn-conv-1')).toBeInTheDocument()
            expect(within(trailing as HTMLElement).getByTestId('conv-move-btn-conv-1')).toBeInTheDocument()
            expect(within(trailing as HTMLElement).getByTestId('conv-delete-btn-conv-1')).toBeInTheDocument()

            fireEvent.click(screen.getByTestId('conv-pin-btn-conv-1'))
            await waitFor(() => {
                expect(pinConversation).toHaveBeenCalledWith('mock-token', 'conv-1')
            })
        })

        test('a project row keeps its plus and swipes left for Rename and Delete project', async () => {
            mockGetProjects.mockResolvedValue({
                projects: [{ projectId: 'proj-1', name: 'Startup', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' }],
            })
            render(<ConversationHistoryComponent menu />)
            const header = await screen.findByTestId('conv-history-project-proj-1')
            const trailing = header.closest('[class*="swipeRow"]')!.querySelector('[data-swipe-tray="trailing"]') as HTMLElement
            expect(within(trailing).getByTestId('conv-history-project-rename-proj-1')).toBeInTheDocument()
            expect(within(trailing).getByTestId('conv-history-project-delete-proj-1')).toBeInTheDocument()
            expect(screen.getByTestId('conv-history-project-new-conv-proj-1')).toBeInTheDocument()
        })
    })

    test('every icon-only control in the widgets is named and shows its name as a tooltip', async () => {
        mockGetProjects.mockResolvedValue({
            projects: [{ projectId: 'proj-1', name: 'Startup', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z' }],
        })
        const { container } = render(<ConversationHistoryComponent />)
        await screen.findByTestId('conv-history-item-conv-1')
        await screen.findByTestId('conv-history-project-proj-1')
        const iconOnly = Array.from(container.querySelectorAll<HTMLElement>('button'))
            .filter(el => (el.textContent ?? '').trim() === '')
        expect(iconOnly.length).toBeGreaterThanOrEqual(5)
        iconOnly.forEach(control => {
            const name = control.getAttribute('aria-label')
            expect(name).toBeTruthy()
            fireEvent.mouseEnter(control.parentElement!)
            expect(within(document.body).getByRole('tooltip')).toHaveTextContent(name!)
            fireEvent.mouseLeave(control.parentElement!)
        })
    })

    test('a row shows its vendors and when it was updated; a fork nests under its parent', async () => {
        answerCalls({ 'GET /api/v1/providers': { providers: [] } })
        const today = new Date()
        today.setHours(9, 15, 0, 0)
        mockGetCustomerConversations.mockResolvedValue({
            conversations: [
                { conversationId: 'conv-a', title: 'Parent chat', createdAt: null, updatedAt: today.toISOString(), vendors: ['OPENAI', 'ANTHROPIC'] },
                { conversationId: 'conv-b', title: 'Forked chat', createdAt: null, updatedAt: '2026-11-07T08:01:00Z', parentConversationId: 'conv-a' },
            ],
            lastEvaluatedKey: null,
        })
        render(
            <QueryClientProvider client={new QueryClient()}>
                <ConversationHistoryComponent />
            </QueryClientProvider>
        )

        const parent = await screen.findByTestId('conv-history-item-conv-a')
        const fork = screen.getByTestId('conv-history-item-conv-b')
        // The fork renders inside its parent's list item, under the parent row
        expect(parent.closest('li')).toContainElement(fork)
        // Today: time only; vendor letters before it
        expect(parent).toHaveTextContent('·')
        expect(parent.textContent).not.toMatch(/2026/)
        // Another day: the date too
        expect(fork.textContent).toMatch(/2026/)
    })

    describe('on Build', () => {
        beforeEach(() => {
            mockPathname = '/build'
            mockGetProjects.mockResolvedValue({
                projects: [{ projectId: 'proj-b', name: 'Repo', createdAt: '', updatedAt: '' }],
            })
        })

        test('every list it fetches is the build space\'s', async () => {
            mockCreateProject.mockResolvedValue({ projectId: 'PRJB2', name: 'Site', createdAt: '', updatedAt: '' })
            render(<ConversationHistoryComponent />)

            await waitFor(() => expect(mockGetCustomerConversations).toHaveBeenCalledWith('mock-token', 15, null, 'build'))
            expect(mockGetPinnedConversations).toHaveBeenCalledWith('mock-token', 'build', null)
            expect(mockGetProjects).toHaveBeenCalledWith('mock-token', 'build')

            fireEvent.click(await screen.findByTestId('conv-history-project-proj-b'))
            await waitFor(() => expect(mockGetProjectConversations).toHaveBeenCalledWith('mock-token', 'proj-b', 50, null, 'build'))

            fireEvent.click(screen.getByTestId('conv-history-new-project'))
            fireEvent.change(screen.getByPlaceholderText('Project name'), { target: { value: 'Site' } })
            fireEvent.click(screen.getByTestId('new-project-create-btn'))
            await waitFor(() => expect(createProject).toHaveBeenCalledWith('mock-token', 'Site', 'build'))
        })

        test("keeps its own cache, and never paints Chat's", async () => {
            saveHistoryCache('cust-1', 'chat', {
                items: [{ conversationId: 'conv-chat', title: 'A chat', createdAt: null, updatedAt: null }],
                pinned: [], lastKey: null, hasMore: false, projects: [], projectItems: {},
            })
            mockGetCustomerConversations.mockReturnValue(new Promise(() => {}))
            render(<ConversationHistoryComponent />)

            expect(screen.queryByText('A chat')).not.toBeInTheDocument()

            mockGetCustomerConversations.mockResolvedValue({ conversations: defaultConversations, lastEvaluatedKey: null })
            act(() => { window.dispatchEvent(new CustomEvent(CONVERSATION_LIST_CHANGED_EVENT, { detail: { space: 'build' } })) })
            await screen.findByTestId('conv-history-item-conv-1')

            await waitFor(() => expect(loadHistoryCache('cust-1', 'build')?.items.map(c => c.conversationId)).toEqual(['conv-1', 'conv-2']))
            expect(loadHistoryCache('cust-1', 'chat')?.items.map(c => c.conversationId)).toEqual(['conv-chat'])
            expect(sessionStorage.getItem('cust-1_conversation_history_cache_v1_build')).not.toBeNull()
            expect(sessionStorage.getItem('cust-1_conversation_history_cache_v1_chat')).not.toBeNull()
            expect(localStorage.getItem('cust-1_conversation_history_cache_v1_build')).toBeNull()
        })

        test("refreshes for its own space's changes and for unscoped ones, not for Chat's", async () => {
            render(<ConversationHistoryComponent />)
            await waitFor(() => expect(mockGetCustomerConversations).toHaveBeenCalledTimes(1))

            act(() => { window.dispatchEvent(new CustomEvent(CONVERSATION_LIST_CHANGED_EVENT, { detail: { space: 'chat' } })) })
            await act(async () => {})
            expect(mockGetCustomerConversations).toHaveBeenCalledTimes(1)
            expect(mockGetPinnedConversations).toHaveBeenCalledTimes(1)

            act(() => { window.dispatchEvent(new CustomEvent(CONVERSATION_LIST_CHANGED_EVENT, { detail: { space: 'build' } })) })
            await waitFor(() => expect(mockGetCustomerConversations).toHaveBeenCalledTimes(2))

            act(() => { window.dispatchEvent(new CustomEvent(CONVERSATION_LIST_CHANGED_EVENT)) })
            await waitFor(() => expect(mockGetCustomerConversations).toHaveBeenCalledTimes(3))
            expect(mockGetProjects).toHaveBeenCalledTimes(2)
        })

        test('opens a conversation on Build, and deleting the open one returns to Build', async () => {
            ;(deleteConversation as jest.Mock).mockResolvedValue(undefined)
            setupMocks({ activeId: 'conv-1' })
            render(<ConversationHistoryComponent />)

            fireEvent.click(await screen.findByTestId('conv-history-item-conv-2'))
            expect(mockNavigate).toHaveBeenCalledWith('/build/conv-2')

            openRowMenu('conv-1')
            fireEvent.click(screen.getByTestId('conv-delete-btn-conv-1'))
            fireEvent.click(screen.getByTestId('delete-conversation-confirm'))
            await waitFor(() => expect(mockNavigate).toHaveBeenCalledWith('/build'))
        })

        test("a chat left open from Chat doesn't join Build's list", async () => {
            setupMocks({ conversationId: 'conv-from-chat', conversationTitle: 'From Chat', conversationSpace: 'chat' })
            render(<ConversationHistoryComponent />)

            await screen.findByTestId('conv-history-item-conv-1')
            expect(screen.queryByText('From Chat')).not.toBeInTheDocument()
        })

        test('a new build chat joins the list when its title arrives', async () => {
            setupMocks({ conversationId: 'conv-new', conversationTitle: 'New build', conversationSpace: 'build' })
            render(<ConversationHistoryComponent />)

            expect(await screen.findByText('New build')).toBeInTheDocument()
        })
    })
})
