import React, { useEffect } from 'react'
import { act, renderHook } from '@testing-library/react'
import { MemoryRouter, useLocation, useNavigate } from 'react-router'
import { ConversationProvider, useConversation } from '../../context/ConversationContext'
import { getConversation } from '../../services/conversationService'
import { generateTextStream } from '../../services/generateTextStreamService'
import { createConversationTitle } from '../../services/createConversationTitleService'
import { markConversationRead } from '../../services/conversationHistoryService'
import { ServerMessageError } from '../../utils/serverMessage'

const mockShowToast = jest.fn()
// The same objects on every render, as the real contexts give them: a new function would load the chat again
const mockAuth = { customerId: 'user123', isAuthenticated: true, isSessionAuthenticated: true, getAccessTokenSilently: async () => 'token' }
const mockAI = {
    config: [{ aiVendor: 'OPENAI', model: 'gpt-4' }],
    setSupplementalText: () => undefined,
    customerInstructions: [],
    systemPrompt: '',
    setSystemPrompt: () => undefined,
    selectedInstructionId: null,
    setSelectedInstructionId: () => undefined,
    selectedAgentId: null,
}
const mockToast = { showToast: mockShowToast }
jest.mock('../../context/AuthContext', () => ({ useAuth: () => mockAuth }))
jest.mock('../../context/AIContext', () => ({ useAI: () => mockAI }))
jest.mock('../../context/LayoutContext', () => ({
    useLayout: () => ({
        setLeftSidebarExpanded: jest.fn(),
        setRightSidebarExpanded: jest.fn(),
        setLeftSidebarMinimized: jest.fn(),
        setHistoryWidgetExpanded: jest.fn(),
    }),
}))
jest.mock('../../context/ToastContext', () => ({ useToast: () => mockToast }))
jest.mock('../../services/generateTextStreamService', () => ({
    ...jest.requireActual('../../services/generateTextStreamService'),
    generateTextStream: jest.fn(),
}))
jest.mock('../../services/conversationService')
jest.mock('../../services/createConversationTitleService')
jest.mock('../../services/conversationHistoryService')
jest.mock('../../services/getAIUsageService')
jest.mock('../../services/cancelGenerationService')

const mockGet = getConversation as jest.Mock
const mockGenerate = generateTextStream as jest.Mock

const chatOf = (id: string) => ({
    conversationId: id,
    blocks: [{
        conversationBlockId: `block-${id}`, promptMessageId: `p-${id}`, prompt: `Question of ${id}`, attachments: [],
        responseMessages: [{ messageId: `r-${id}`, previousMessageId: `p-${id}`, text: `Answer of ${id}`, aiVendor: 'OPENAI' }],
        isLoading: false, status: 'resolved',
    }],
    older: null, title: `Title of ${id}`, instructionId: null, role: 'OWNER', pendingRuns: [], space: 'chat',
})

/** The answer to a request for chat B, which comes when the test says so. */
let answerB: { resolve: (chat: unknown) => void; reject: (error: unknown) => void }
/** The reply being written in the chat that is left. */
let reply: { write: (chunk: string) => void; end: () => void }

/** The page's part in it: it opens the chat its address names, when that isn't the one on screen. */
function usePage() {
    const chat = useConversation()
    const { pathname } = useLocation()
    const goTo = useNavigate()
    const { loadConversation, resetConversation, conversationId } = chat
    const asked = pathname.split('/')[2]
    useEffect(() => {
        if (asked && asked !== conversationId) loadConversation(asked)
    }, [asked, conversationId, loadConversation])
    useEffect(() => {
        if (!asked && conversationId) resetConversation()
    }, [asked, conversationId, resetConversation])
    return { chat, pathname, goTo }
}
type Page = { current: ReturnType<typeof usePage> }

const goTo = (page: Page, path: string) => act(async () => { await page.current.goTo(path) })
const lastTurn = (page: Page) => page.current.chat.conversationBlockList[page.current.chat.conversationBlockList.length - 1]
const text = (page: Page) => lastTurn(page).responseMessages[0]?.text

/** A chat on screen with a reply being written. */
async function writingIn(path: string): Promise<Page> {
    const { result } = renderHook(usePage, {
        wrapper: ({ children }: { children: React.ReactNode }) => (
            // As in index.tsx
            <MemoryRouter initialEntries={[path]} useTransitions={false}>
                <ConversationProvider>{children}</ConversationProvider>
            </MemoryRouter>
        ),
    })
    await act(async () => undefined)
    act(() => { result.current.chat.addNewConversationBlockWithId('sent') })
    act(() => { void result.current.chat.generateResponsesStream('sent', 'Go on') })
    await act(async () => undefined)
    act(() => reply.write('Half'))
    return result
}

beforeEach(() => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    ;(createConversationTitle as jest.Mock).mockResolvedValue({})
    ;(markConversationRead as jest.Mock).mockResolvedValue(undefined)
    mockGet.mockReset().mockImplementation((_, id: string) => (id === 'b'
        ? new Promise((resolve, reject) => { answerB = { resolve, reject } })
        : Promise.resolve(chatOf(id))))
    mockGenerate.mockReset().mockImplementation((_, request, onDelta, onMetadata) => {
        onMetadata({ conversationId: request.conversationId || 'new', messageId: 'p-sent', responseMessageId: 'r-sent' })
        return new Promise<void>(resolve => { reply = { write: onDelta, end: resolve } })
    })
})

describe('going back to a chat before the other one is there', () => {
    test.each([
        ['fails', () => answerB.reject(Object.assign(new Error('HTTP 500'), { status: 500 }))],
        ['is refused', () => answerB.reject(Object.assign(new Error('HTTP 403'), { status: 403 }))],
        ['comes', () => answerB.resolve(chatOf('b'))],
    ])('its reply goes on and ends, when the other one then %s', async (_, answer) => {
        const page = await writingIn('/chat/a')
        await goTo(page, '/chat/b')
        act(() => reply.write(' and'))
        await goTo(page, '/chat/a')
        await act(async () => answer())
        expect(page.current.chat.conversationId).toBe('a')
        expect(lastTurn(page)).toMatchObject({ prompt: 'Go on', isLoading: true })

        await act(async () => { reply.write(' whole'); reply.end() })
        expect(text(page)).toBe('Half and whole')
        expect(lastTurn(page)).toMatchObject({ isLoading: false, status: 'resolved' })
        expect(page.current.pathname).toBe('/chat/a')
        expect(mockGet.mock.calls.map(call => call[1])).toEqual(['a', 'b'])
        expect(mockShowToast).not.toHaveBeenCalled()
    })

    test('a new chat keeps the reply to its first question too', async () => {
        const page = await writingIn('/chat')
        await goTo(page, '/chat/b')
        await goTo(page, '/chat')
        await act(async () => answerB.resolve(chatOf('b')))
        await act(async () => { reply.write(' and whole'); reply.end() })
        expect(text(page)).toBe('Half and whole')
        expect(lastTurn(page).isLoading).toBe(false)
        expect(page.current.pathname).toBe('/chat/new')
        expect(page.current.chat.conversationId).toBe('new')
    })
})

describe('a reply that ends while another chat is on its way', () => {
    test.each(['/chat/a', '/chat'])('ends where it is and does not call the person back (from %s)', async from => {
        const page = await writingIn(from)
        await goTo(page, '/chat/b')
        await act(async () => { reply.write(' and whole'); reply.end() })
        expect(text(page)).toBe('Half and whole')
        expect(lastTurn(page).isLoading).toBe(false)
        expect(page.current.pathname).toBe('/chat/b')

        await act(async () => answerB.resolve(chatOf('b')))
        expect(page.current.pathname).toBe('/chat/b')
        expect(page.current.chat.conversationBlockList.map(block => block.prompt)).toEqual(['Question of b'])
        expect(mockGet.mock.calls.filter(call => call[1] === 'b')).toHaveLength(1)
    })

    test.each([
        ['opened', () => answerB.resolve(chatOf('b')), null, 'Title of b'],
        ['could not be opened', () => answerB.reject(new ServerMessageError('Busy', 503, 'SERVER_BUSY')), 'Busy', null],
    ])('leaves the other one alone once it %s, and so does the title of the chat that was left', async (_, answer, said, title) => {
        let nameIt!: (named: { title: string }) => void
        ;(createConversationTitle as jest.Mock).mockReturnValue(new Promise(resolve => { nameIt = resolve }))
        const page = await writingIn('/chat')
        await goTo(page, '/chat/b')
        await act(async () => answer())
        await act(async () => { reply.write(' and whole'); reply.end(); nameIt({ title: 'Title of the chat that was left' }) })
        expect(createConversationTitle).toHaveBeenCalledTimes(1)
        expect(page.current.chat.conversationTitle).toBe(title)
        expect(page.current.pathname).toBe('/chat/b')
        expect(page.current.chat.conversationId).toBe('b')
        expect(page.current.chat.openFailure?.message ?? null).toBe(said)
        expect(page.current.chat.conversationBlockList.some(block => block.prompt === 'Go on')).toBe(false)
    })
})
