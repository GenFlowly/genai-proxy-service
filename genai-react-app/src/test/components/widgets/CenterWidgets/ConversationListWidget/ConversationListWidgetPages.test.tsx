import React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, NavigateFunction, Route, Routes, useNavigate, useParams } from 'react-router'
import ConversationListWidget from '../../../../../components/widgets/CenterWidgets/ConversationListWidget/ConversationListWidget'
import { ConversationProvider, useConversation } from '../../../../../context/ConversationContext'
import { useOlderTurns } from '../../../../../context/OlderTurnsContext'
import { getConversation } from '../../../../../services/conversationService'

// The real chat context and the real library widget; only the services and the account are stubbed
const mockGetToken = jest.fn()
jest.mock('../../../../../context/AuthContext', () => ({
    useAuth: () => ({
        isAuthenticated: true,
        isSessionAuthenticated: true,
        customerId: 'CU1',
        aiVendorAPIKeyStatusList: [{ aiVendor: 'OPENAI', isAPIKeyValid: true }],
        getAccessTokenSilently: mockGetToken,
    }),
}))
const mockAI = {
    config: [], setSelectedInstructionId: () => undefined, setSystemPrompt: () => undefined, setSupplementalText: () => undefined,
    customerInstructions: [], systemPrompt: '', selectedInstructionId: null, selectedAgentId: null,
}
jest.mock('../../../../../context/AIContext', () => ({ useAI: () => mockAI }))
const mockLayout = {
    isChatSidebarExpanded: true, isAiDockExpanded: false, setLeftSidebarExpanded: () => undefined, setRightSidebarExpanded: () => undefined,
    setLeftSidebarMinimized: () => undefined, setHistoryWidgetExpanded: () => undefined,
}
jest.mock('../../../../../context/LayoutContext', () => ({ useLayout: () => mockLayout }))
const mockToast = { showToast: () => undefined }
jest.mock('../../../../../context/ToastContext', () => ({ useToast: () => mockToast }))
jest.mock('../../../../../hooks/useVendorDisplayNames', () => ({ useVendorDisplayNames: () => (id: string) => id }))
jest.mock('../../../../../hooks/useSpaceAgents', () => ({ useCodeAgentNeeded: () => false }))
jest.mock('../../../../../hooks/useLocalCodeAgent', () => ({ useLocalCodeAgent: () => null }))
jest.mock('../../../../../components/widgets/CenterWidgets/ConversationListWidget/InstructionChip', () => ({
    __esModule: true,
    default: () => null,
}))
jest.mock('../../../../../services/conversationService')
jest.mock('../../../../../services/conversationHistoryService')

const mockGet = getConversation as jest.Mock
const FIRST_PAGE = 100

const turn = (n: number) => ({
    conversationBlockId: `block-r-${n}`,
    promptMessageId: `p-${n}`,
    prompt: `Question ${n}`,
    attachments: [],
    responseMessages: [{ messageId: `r-${n}`, previousMessageId: `p-${n}`, text: `Answer ${n}`, aiVendor: 'OPENAI', isLoading: false, learnedFacts: [] }],
    isLoading: false,
    status: 'resolved',
})
const turns = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => turn(from + i))
/** A chat of `total` turns in pages of `perPage`, as the service reads it; whole without pages. */
const chatOf = (total: number, perPage: number) => async (_token: string, conversationId: string, cursor?: string) => {
    const end = cursor ? Number(cursor) : total
    const start = Math.max(0, end - perPage)
    return {
        conversationId, blocks: turns(start + 1, end), older: start > 0 ? { cursor: String(start), turns: start, usage: [] } : null,
        title: 'Title', instructionId: null, role: 'OWNER', pendingRuns: [], space: 'chat',
    }
}

let navigate: NavigateFunction
let openAgain: () => Promise<void>
let loadOlderTurns: () => Promise<void>
function Chat(): React.ReactElement {
    const { id } = useParams()
    const { conversationId, loadConversation } = useConversation()
    navigate = useNavigate()
    openAgain = () => loadConversation(id!)
    loadOlderTurns = useOlderTurns().loadOlderTurns
    React.useEffect(() => {
        if (id !== conversationId) loadConversation(id!)
    }, [id, conversationId, loadConversation])
    return (
        <div data-testid="center-section-scroll">
            <div data-testid="center-section"><ConversationListWidget /></div>
        </div>
    )
}
const renderAt = async (path: string, state?: unknown) => {
    render(
        <MemoryRouter initialEntries={[{ pathname: path, state }]}>
            <ConversationProvider>
                <Routes><Route path="/chat/:id" element={<Chat />} /></Routes>
            </ConversationProvider>
        </MemoryRouter>
    )
    await act(async () => undefined)
}
const passTime = (ms: number) => act(async () => { jest.advanceTimersByTime(ms) })
const settled = async () => {
    for (let i = 0; i < 20; i++) await passTime(20)
    for (let i = 0; i < 8; i++) await passTime(500)
}

/** The turns the view was brought to, in order, without repeats. */
let shown: string[] = []
const lastShown = () => shown[shown.length - 1]
const composer = () => document.querySelector('[data-composer-sticky]')
const askedForPages = () => mockGet.mock.calls.filter(call => call[2]).length

beforeEach(() => {
    jest.useFakeTimers()
    mockGetToken.mockResolvedValue('tok')
    const { markConversationRead } = require('../../../../../services/conversationHistoryService')
    markConversationRead.mockResolvedValue(undefined)
    shown = []
    window.HTMLElement.prototype.scrollIntoView = function (this: Element) {
        const id = this.closest('.conversation-block-item')?.getAttribute('data-block-id') ?? ''
        if (lastShown() !== id) shown.push(id)
    }
    Element.prototype.scrollTo = jest.fn() as typeof Element.prototype.scrollTo
    window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver
    window.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof IntersectionObserver
})
afterEach(() => jest.useRealTimers())

describe('the composer of a chat in parts', () => {
    test('a page of a single turn is not a new chat: the composer is a follow-up', async () => {
        mockGet.mockImplementation(chatOf(FIRST_PAGE, 1))
        await renderAt('/chat/c1')
        expect(screen.getByText('Question 100')).toBeInTheDocument()
        expect(composer()).toHaveAttribute('data-composer-sticky', 'true')
    })

    test('it is still there when the chat loads a second time', async () => {
        mockGet.mockImplementation(chatOf(FIRST_PAGE, 1))
        await renderAt('/chat/c1')
        await act(async () => { await openAgain() })
        expect(composer()).toHaveAttribute('data-composer-sticky', 'true')
    })
})

describe('a cited reply', () => {
    test('of the newest page is shown by the library, with nothing loaded for it', async () => {
        mockGet.mockImplementation(chatOf(FIRST_PAGE, 5))
        await renderAt('/chat/c1', { revealMessageId: 'r-97' })
        await settled()
        expect(shown).toEqual(['block-r-97'])
        expect(askedForPages()).toBe(0)
    })

    test('that is not loaded is loaded back to and shown, once', async () => {
        mockGet.mockImplementation(chatOf(FIRST_PAGE, 5))
        await renderAt('/chat/c1', { revealMessageId: 'r-88' })
        await settled()
        expect(askedForPages()).toBe(2)
        expect(lastShown()).toBe('block-r-88')

        shown = []
        await act(async () => { await openAgain() })
        await settled()
        expect(askedForPages()).toBe(2)
        expect(shown).not.toContain('block-r-88')
    })

    test('found by its prompt as well', async () => {
        mockGet.mockImplementation(chatOf(FIRST_PAGE, 5))
        await renderAt('/chat/c1', { revealMessageId: 'p-93' })
        await settled()
        expect(lastShown()).toBe('block-r-93')
    })

    test('stays wanted when the chat loads a second time as the page starts', async () => {
        mockGet.mockImplementation(chatOf(FIRST_PAGE, 5))
        await renderAt('/chat/c1', { revealMessageId: 'r-88' })
        await act(async () => { await openAgain() })
        await settled()
        expect(lastShown()).toBe('block-r-88')
    })

    test('in the chat already open: loaded back to as well, and again when it is asked for again', async () => {
        mockGet.mockImplementation(chatOf(FIRST_PAGE, 5))
        await renderAt('/chat/c1')
        await settled()
        expect(lastShown()).toBe('block-r-100')

        await act(async () => { navigate('/chat/c1', { state: { revealMessageId: 'r-93' } }) })
        await settled()
        expect(lastShown()).toBe('block-r-93')
        expect(askedForPages()).toBe(1)

        await act(async () => { navigate('/chat/c1', { state: { revealMessageId: 'r-99' } }) })
        await settled()
        expect(lastShown()).toBe('block-r-99')
        await act(async () => { navigate('/chat/c1', { state: { revealMessageId: 'r-93' } }) })
        await settled()
        expect(lastShown()).toBe('block-r-93')
        expect(askedForPages()).toBe(1)
    })

    test('the person scrolls away from is given up, and does not pull them back when it comes in', async () => {
        let answer: () => void = () => undefined
        const read = chatOf(FIRST_PAGE, 5)
        mockGet.mockImplementation(async (token: string, id: string, cursor?: string) => {
            if (cursor) await new Promise<void>(resolve => { answer = resolve })
            return read(token, id, cursor)
        })
        await renderAt('/chat/c1', { revealMessageId: 'r-93' })
        await passTime(200)
        expect(askedForPages()).toBe(1)
        shown = []
        await act(async () => { screen.getByText('Question 98').dispatchEvent(new WheelEvent('wheel', { bubbles: true })) })
        await act(async () => { answer() })
        await settled()
        expect(screen.getByText('Question 93')).toBeInTheDocument()
        expect(shown).toEqual([])
    })

    test('that is not loaded is loaded back to also after one that was', async () => {
        mockGet.mockImplementation(chatOf(FIRST_PAGE, 5))
        await renderAt('/chat/c1', { revealMessageId: 'r-97' })
        await settled()
        await act(async () => { navigate('/chat/c1', { state: { revealMessageId: 'r-88' } }) })
        await settled()
        expect(askedForPages()).toBe(2)
        expect(lastShown()).toBe('block-r-88')
    })

    test('shown once is not shown again when its turn comes in anew with an older page', async () => {
        mockGet.mockImplementation(chatOf(FIRST_PAGE, 5))
        await renderAt('/chat/c1', { revealMessageId: 'r-97' })
        await settled()
        mockGet.mockImplementation(chatOf(FIRST_PAGE + 10, 5))
        await act(async () => { await openAgain() })
        await settled()
        shown = []
        await act(async () => { await loadOlderTurns() })
        await act(async () => { await loadOlderTurns() })
        await settled()
        expect(screen.getByText('Question 97')).toBeInTheDocument()
        expect(shown).toEqual([])
    })

    test('of another chat is not looked for in the one still on screen', async () => {
        const read = chatOf(FIRST_PAGE, 5)
        let answer: () => void = () => undefined
        mockGet.mockImplementation(async (token: string, id: string, cursor?: string) => {
            if (id === 'c2') await new Promise<void>(resolve => { answer = resolve })
            return read(token, id, cursor)
        })
        await renderAt('/chat/c1')
        await settled()
        await act(async () => { navigate('/chat/c2', { state: { revealMessageId: 'r-98' } }) })
        await settled()
        expect(askedForPages()).toBe(0)
        shown = []
        await act(async () => { answer() })
        await settled()
        expect(lastShown()).toBe('block-r-98')
        expect(askedForPages()).toBe(0)
    })

    test('of a chat that comes whole is shown as before', async () => {
        mockGet.mockImplementation(chatOf(5, 5))
        await renderAt('/chat/c1', { revealMessageId: 'r-2' })
        await settled()
        expect(shown).toEqual(['block-r-2'])
        expect(screen.queryByTestId('older-turns')).not.toBeInTheDocument()
    })
})

test('a composer that gets the caret out of view is put in it at once', async () => {
    mockGet.mockImplementation(chatOf(40, 25))
    await renderAt('/chat/c1')
    await settled()
    const element = composer()!
    element.setAttribute('data-composer-sticky', 'false')
    element.scrollIntoView = jest.fn()
    fireEvent.focusIn(element)
    await passTime(20)
    expect(element.scrollIntoView).toHaveBeenCalledWith({ behavior: 'instant', block: 'start' })
})
