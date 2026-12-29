import React from 'react'
import { act, renderHook } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { ConversationProvider, useConversation } from '../../context/ConversationContext'
import { useOlderTurns } from '../../context/OlderTurnsContext'
import { getConversation, getConversationOutline } from '../../services/conversationService'
import { generateTextStream, StreamGenerationError, StreamTruncatedError } from '../../services/generateTextStreamService'
import { createConversationTitle } from '../../services/createConversationTitleService'
import { markConversationRead } from '../../services/conversationHistoryService'
import { ServerMessageError } from '../../utils/serverMessage'

const mockSetInstruction = jest.fn()
const mockShowToast = jest.fn()
const mockNavigate = jest.fn()
const mockGetToken = jest.fn()
const mockLogin = jest.fn()
let mockIsSignedIn = true
jest.mock('react-router', () => ({ ...jest.requireActual('react-router'), useNavigate: () => mockNavigate }))
jest.mock('../../context/AuthContext', () => ({
    useAuth: () => ({
        customerId: 'user123',
        isAuthenticated: mockIsSignedIn,
        isSessionAuthenticated: mockIsSignedIn,
        getAccessTokenSilently: mockGetToken,
        loginWithRedirect: mockLogin,
    }),
}))
jest.mock('../../context/AIContext', () => ({
    useAI: () => ({
        config: [{ aiVendor: 'OPENAI', model: 'gpt-4' }],
        setSupplementalText: jest.fn(),
        customerInstructions: [],
        systemPrompt: '',
        setSystemPrompt: jest.fn(),
        selectedInstructionId: null,
        setSelectedInstructionId: mockSetInstruction,
        selectedAgentId: null,
    }),
}))
jest.mock('../../context/LayoutContext', () => ({
    useLayout: () => ({
        setLeftSidebarExpanded: jest.fn(),
        setRightSidebarExpanded: jest.fn(),
        setLeftSidebarMinimized: jest.fn(),
        setHistoryWidgetExpanded: jest.fn(),
    }),
}))
jest.mock('../../context/ToastContext', () => ({ useToast: () => ({ showToast: mockShowToast }) }))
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
const mockOutline = getConversationOutline as jest.Mock
const mockGenerate = generateTextStream as jest.Mock

const turn = (n: number, overrides: Record<string, unknown> = {}) => ({
    conversationBlockId: `block-r-${n}`,
    promptMessageId: `p-${n}`,
    prompt: `Question ${n}`,
    attachments: [],
    responseMessages: [{ messageId: `r-${n}`, previousMessageId: `p-${n}`, text: `Answer ${n}`, aiVendor: 'OPENAI' }],
    isLoading: false,
    status: 'resolved',
    ...overrides,
})
const turns = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => turn(from + i))
const before = (count: number) => (count > 0 ? { cursor: `before-${count + 1}`, turns: count, usage: [] } : null)
const page = (from: number, to: number, overrides: Record<string, unknown> = {}) => ({
    conversationId: 'c1', blocks: turns(from, to), older: before(from - 1), title: 'Title', instructionId: 'I-1', role: 'OWNER', pendingRuns: [], space: 'chat', ...overrides,
})
const failure = (status: number) => Object.assign(new Error(`HTTP ${status}`), { status })

/** An answer that arrives when the test says so. */
function later<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
    return { promise, resolve, reject }
}

const setUp = (path = '/') => renderHook(() => ({ chat: useConversation(), older: useOlderTurns() }), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
        <MemoryRouter initialEntries={[path]}><ConversationProvider>{children}</ConversationProvider></MemoryRouter>
    ),
})
type Chat = ReturnType<typeof setUp>['result']
const numbers = (result: Chat) => result.current.chat.conversationBlockList.map(b => b.prompt.replace('Question ', ''))
const prompts = (result: Chat) => result.current.chat.conversationBlockList.map(b => b.prompt)
const send = async (result: Chat, prompt: string) => {
    act(() => { result.current.chat.addNewConversationBlockWithId('sent-1') })
    await act(async () => { void result.current.chat.generateResponsesStream('sent-1', prompt) })
}
const open = async (result: Chat, id = 'c1') => act(async () => { await result.current.chat.loadConversation(id) })
const loadOlder = async (result: Chat) => act(async () => { await result.current.older.loadOlderTurns() })

beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    mockIsSignedIn = true
    mockGetToken.mockResolvedValue('token')
    ;(createConversationTitle as jest.Mock).mockResolvedValue({ title: 'A title' })
    ;(markConversationRead as jest.Mock).mockResolvedValue(undefined)
})

describe('opening a chat', () => {
    test('a chat in parts opens with its newest turns and what lies before them', async () => {
        mockGet.mockResolvedValue(page(51, 75))
        const { result } = setUp()
        await open(result)

        expect(mockGet).toHaveBeenCalledWith('token', 'c1')
        expect(numbers(result)).toHaveLength(25)
        expect(result.current.older).toMatchObject({ isPaged: true, older: { turns: 50 }, isLoading: false, hasFailed: false })
    })

    test('a chat of exactly one page, and a whole chat, have nothing to load', async () => {
        mockGet.mockResolvedValue(page(1, 25))
        const { result } = setUp()
        await open(result)
        await loadOlder(result)

        expect(result.current.older).toMatchObject({ isPaged: false, older: null })
        expect(mockGet).toHaveBeenCalledTimes(1)
    })

    test('a chat opened again keeps the prompt being written, and another chat does not', async () => {
        mockGet.mockResolvedValue(page(51, 52))
        const { result } = setUp()
        await open(result)
        act(() => { result.current.chat.addNewConversationBlockWithId('draft-1') })
        expect(result.current.chat.conversationBlockList).toHaveLength(3)

        await open(result)
        expect(result.current.chat.conversationBlockList.map(b => b.conversationBlockId)).toEqual(['block-r-51', 'block-r-52', 'draft-1'])

        mockGet.mockResolvedValue(page(1, 2, { conversationId: 'c2' }))
        await open(result, 'c2')
        expect(result.current.chat.conversationBlockList).toHaveLength(2)
    })

    test('a chat that cannot be opened has nothing before it', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined)
        mockGet.mockResolvedValueOnce(page(51, 75)).mockRejectedValueOnce(new ServerMessageError('Try again later', 503))
        const { result } = setUp('/chat/c2')
        await open(result)
        await open(result, 'c2')
        expect(result.current.chat.openFailure).not.toBeNull()
        expect(result.current.older).toMatchObject({ isPaged: false, older: null })
    })

    test('a new chat has nothing before it', async () => {
        mockGet.mockResolvedValue(page(51, 75))
        const { result } = setUp()
        await open(result)
        act(() => { result.current.chat.resetConversation() })
        expect(result.current.older).toMatchObject({ isPaged: false, older: null })
    })
})

describe('loading the page before', () => {
    test('its turns come first, and what lies before it replaces what was known', async () => {
        mockGet.mockResolvedValueOnce(page(51, 75)).mockResolvedValueOnce(page(26, 50)).mockResolvedValueOnce(page(1, 25))
        const { result } = setUp()
        await open(result)

        await loadOlder(result)
        expect(mockGet).toHaveBeenLastCalledWith('token', 'c1', 'before-51')
        expect(numbers(result)).toEqual(Array.from({ length: 50 }, (_, i) => String(26 + i)))
        expect(result.current.older.older).toEqual(before(25))

        await loadOlder(result)
        expect(mockGet).toHaveBeenLastCalledWith('token', 'c1', 'before-26')
        expect(numbers(result)).toEqual(Array.from({ length: 75 }, (_, i) => String(1 + i)))
        expect(result.current.older).toMatchObject({ older: null, isPaged: true })

        await loadOlder(result)
        expect(mockGet).toHaveBeenCalledTimes(3)
    })

    test('a page that is there waits until the view rests, and is dropped when the chat is left meanwhile', async () => {
        const rest = later<void>()
        mockGet.mockResolvedValueOnce(page(51, 75)).mockResolvedValueOnce(page(26, 50))
        const { result } = setUp()
        await open(result)
        await act(async () => { void result.current.older.loadOlderTurns(() => rest.promise) })
        expect(numbers(result)[0]).toBe('51')
        expect(result.current.older.isLoading).toBe(true)
        await act(async () => rest.resolve())
        expect(numbers(result)[0]).toBe('26')

        const other = later<void>()
        mockGet.mockResolvedValueOnce(page(1, 25)).mockResolvedValueOnce(page(1, 2, { conversationId: 'c2' }))
        await act(async () => { void result.current.older.loadOlderTurns(() => other.promise) })
        await open(result, 'c2')
        await act(async () => other.resolve())
        expect(numbers(result)).toEqual(['1', '2'])
    })

    test('it touches nothing else of the chat', async () => {
        mockGet.mockResolvedValueOnce(page(51, 75))
            .mockResolvedValueOnce(page(26, 50, { title: 'Other', role: 'VIEW', instructionId: 'I-9', space: 'build' }))
        const { result } = setUp()
        await open(result)
        mockSetInstruction.mockClear()
        ;(markConversationRead as jest.Mock).mockClear()
        const loaded = result.current.chat.conversationBlockList

        await loadOlder(result)
        expect(result.current.chat).toMatchObject({ conversationId: 'c1', conversationTitle: 'Title', conversationRole: 'OWNER' })
        expect(mockSetInstruction).not.toHaveBeenCalled()
        expect(markConversationRead).not.toHaveBeenCalled()
        // The loaded turns are the same objects: nothing of theirs is drawn anew
        result.current.chat.conversationBlockList.slice(25).forEach((block, i) => expect(block).toBe(loaded[i]))
    })

    test('one request at a time', async () => {
        const slow = later<unknown>()
        mockGet.mockResolvedValueOnce(page(51, 75)).mockReturnValueOnce(slow.promise)
        const { result } = setUp()
        await open(result)
        await act(async () => {
            result.current.older.loadOlderTurns()
            result.current.older.loadOlderTurns()
        })
        expect(result.current.older.isLoading).toBe(true)
        expect(mockGet).toHaveBeenCalledTimes(2)

        await act(async () => slow.resolve(page(26, 50)))
        expect(result.current.older.isLoading).toBe(false)
        expect(numbers(result)).toHaveLength(50)
    })

    test('two pages with the same prompt text are different turns; a turn on both pages is one', async () => {
        const same = (from: number, to: number) => turns(from, to).map(t => ({ ...t, prompt: 'Go on' }))
        mockGet.mockResolvedValueOnce(page(51, 52, { blocks: same(51, 52) }))
            .mockResolvedValueOnce(page(49, 51, { blocks: same(49, 51) }))
        const { result } = setUp()
        await open(result)
        await loadOlder(result)
        expect(result.current.chat.conversationBlockList.map(b => b.conversationBlockId))
            .toEqual(['block-r-49', 'block-r-50', 'block-r-51', 'block-r-52'])
    })

    test('a page that arrives after another chat was opened is dropped', async () => {
        const slow = later<unknown>()
        mockGet.mockResolvedValueOnce(page(51, 75)).mockReturnValueOnce(slow.promise)
            .mockResolvedValueOnce(page(11, 12, { conversationId: 'c2' }))
        const { result } = setUp()
        await open(result)
        await act(async () => { result.current.older.loadOlderTurns() })
        await open(result, 'c2')
        expect(result.current.older.isLoading).toBe(false)

        await act(async () => slow.resolve(page(26, 50)))
        expect(numbers(result)).toEqual(['11', '12'])
        expect(result.current.older.older).toEqual(before(10))
    })

    test('so is one of an earlier opening of the same chat', async () => {
        const slow = later<unknown>()
        mockGet.mockResolvedValueOnce(page(51, 75)).mockReturnValueOnce(slow.promise).mockResolvedValueOnce(page(76, 100))
        const { result } = setUp()
        await open(result)
        await act(async () => { result.current.older.loadOlderTurns() })
        await open(result)
        await act(async () => slow.resolve(page(26, 50)))
        expect(numbers(result)).toEqual(Array.from({ length: 25 }, (_, i) => String(76 + i)))
        expect(result.current.older.older).toEqual(before(75))
    })

    test('a failure of a chat that was left says nothing about the one on screen', async () => {
        const slow = later<unknown>()
        mockGet.mockResolvedValueOnce(page(51, 75)).mockReturnValueOnce(slow.promise)
            .mockResolvedValueOnce(page(11, 12, { conversationId: 'c2' }))
        const { result } = setUp()
        await open(result)
        await act(async () => { result.current.older.loadOlderTurns() })
        await open(result, 'c2')
        await act(async () => slow.reject(failure(403)))
        expect(result.current.older.hasFailed).toBe(false)
        expect(mockNavigate).not.toHaveBeenCalled()
    })

    test('a page of a chat that was left ends its own loading only', async () => {
        const left = later<unknown>()
        const slow = later<unknown>()
        mockGet.mockResolvedValueOnce(page(51, 75)).mockReturnValueOnce(left.promise)
            .mockResolvedValueOnce(page(51, 75, { conversationId: 'c2' })).mockReturnValueOnce(slow.promise)
        const { result } = setUp()
        await open(result)
        await act(async () => { result.current.older.loadOlderTurns() })
        await open(result, 'c2')
        await act(async () => { result.current.older.loadOlderTurns() })
        await act(async () => left.resolve(page(26, 50)))
        expect(result.current.older.isLoading).toBe(true)
        await act(async () => slow.resolve(page(26, 50)))
        expect(result.current.older.isLoading).toBe(false)
    })

    test('a page that fails leaves the chat as it is, and can be asked for again', async () => {
        mockGet.mockResolvedValueOnce(page(51, 75)).mockRejectedValueOnce(failure(500)).mockResolvedValueOnce(page(26, 50))
        const { result } = setUp()
        await open(result)
        await loadOlder(result)
        expect(result.current.older).toMatchObject({ hasFailed: true, isLoading: false, older: { turns: 50 } })
        expect(numbers(result)).toHaveLength(25)
        expect(result.current.chat.openFailure).toBeNull()

        await loadOlder(result)
        expect(result.current.older.hasFailed).toBe(false)
        expect(numbers(result)).toHaveLength(50)
    })

    test('a page too large to read ends with what the server said; another failure has no such words', async () => {
        mockGet.mockResolvedValueOnce(page(51, 75))
            .mockRejectedValueOnce(new ServerMessageError('This conversation is too long to open.', 413, 'CONVERSATION_TOO_LARGE'))
            .mockRejectedValueOnce(new ServerMessageError('The server is busy.', 503, 'SERVER_BUSY'))
        const { result } = setUp()
        await open(result)
        await loadOlder(result)
        expect(result.current.older).toMatchObject({ hasFailed: true, refusal: 'This conversation is too long to open.', older: { turns: 50 } })
        expect(numbers(result)).toHaveLength(25)

        await loadOlder(result)
        expect(result.current.older).toMatchObject({ hasFailed: true, refusal: null })
    })

    test('a failure is over when a turn is asked for, and when a chat opens', async () => {
        mockGet.mockResolvedValueOnce(page(51, 75)).mockRejectedValueOnce(failure(500))
            .mockRejectedValueOnce(failure(500)).mockResolvedValueOnce(page(51, 75, { conversationId: 'c2' }))
        const { result } = setUp()
        await open(result)
        await loadOlder(result)
        act(() => result.current.older.seekTurn(null))
        expect(result.current.older.hasFailed).toBe(true)
        act(() => result.current.older.seekTurn({ number: 3 }))
        expect(result.current.older.hasFailed).toBe(false)

        await loadOlder(result)
        expect(result.current.older.hasFailed).toBe(true)
        await open(result, 'c2')
        expect(result.current.older.hasFailed).toBe(false)
    })

    test.each([
        ['the same page', () => page(51, 75)],
        ['nothing', () => page(51, 75, { blocks: [] })],
    ])('a page that leads no further back (%s) ends in Try again, not in one request after the other', async (_, stuck) => {
        mockGet.mockResolvedValueOnce(page(51, 75)).mockResolvedValueOnce(stuck()).mockResolvedValueOnce(page(26, 50))
        const { result } = setUp()
        await open(result)
        await loadOlder(result)
        expect(result.current.older).toMatchObject({ hasFailed: true, isLoading: false, older: { turns: 50 } })
        expect(numbers(result)).toHaveLength(25)

        await loadOlder(result)
        expect(result.current.older.hasFailed).toBe(false)
        expect(numbers(result)).toHaveLength(50)
    })

    test('access lost meanwhile leaves the chat, as opening it would', async () => {
        mockGet.mockResolvedValueOnce(page(51, 75)).mockRejectedValueOnce(failure(403))
        const { result } = setUp()
        await open(result)
        await loadOlder(result)
        expect(mockShowToast).toHaveBeenCalledTimes(1)
        expect(mockNavigate).toHaveBeenCalledWith('/chat')
        // The page stays on screen until another comes: nothing may ask again meanwhile
        expect(result.current.older).toMatchObject({ hasFailed: true, refusal: 'HTTP 403' })
    })
})

describe('a cursor the server refuses', () => {
    test('the chat opens again from its newest page; a second refusal ends in Try again', async () => {
        mockGet.mockResolvedValueOnce(page(51, 75))
            .mockRejectedValueOnce(failure(400)).mockResolvedValueOnce(page(61, 85))
            .mockRejectedValueOnce(failure(400)).mockResolvedValueOnce(page(62, 86)).mockResolvedValueOnce(page(37, 61))
        const { result } = setUp()
        await open(result)

        await loadOlder(result)
        expect(mockGet).toHaveBeenLastCalledWith('token', 'c1')
        expect(numbers(result)[0]).toBe('61')
        expect(result.current.older).toMatchObject({ hasFailed: false, isLoading: false, older: { turns: 60 } })

        await loadOlder(result)
        expect(mockGet).toHaveBeenCalledTimes(4)
        expect(result.current.older.hasFailed).toBe(true)
        expect(numbers(result)[0]).toBe('61')

        // Try again doesn't send the refused cursor once more: it brings a new one
        await loadOlder(result)
        expect(mockGet).toHaveBeenCalledTimes(5)
        expect(mockGet).toHaveBeenLastCalledWith('token', 'c1')
        expect(result.current.older).toMatchObject({ hasFailed: false, isLoading: false, older: { turns: 61 } })
        await loadOlder(result)
        expect(mockGet).toHaveBeenLastCalledWith('token', 'c1', 'before-62')
        expect(numbers(result)[0]).toBe('37')
    })

    test('a chat that can\'t be opened anew leaves Try again, which opens it when it can be', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined)
        mockGet.mockResolvedValueOnce(page(51, 75)).mockRejectedValueOnce(failure(400))
            .mockRejectedValueOnce(failure(500)).mockRejectedValueOnce(failure(500)).mockResolvedValueOnce(page(52, 76))
        const { result } = setUp()
        await open(result)
        for (let i = 0; i < 2; i++) {
            await loadOlder(result)
            expect(result.current.older).toMatchObject({ hasFailed: true, isLoading: false })
            expect(numbers(result)[0]).toBe('51')
        }
        await loadOlder(result)
        expect(mockGet.mock.calls.slice(2)).toEqual([['token', 'c1'], ['token', 'c1'], ['token', 'c1']])
        expect(result.current.older.hasFailed).toBe(false)
        expect(numbers(result)[0]).toBe('52')
    })

    test('not while a reply is written: that would throw the reply away', async () => {
        mockGet.mockResolvedValueOnce(page(51, 75)).mockRejectedValueOnce(failure(400))
        mockGenerate.mockImplementation(() => new Promise(() => undefined))
        const { result } = setUp()
        await open(result)
        act(() => { result.current.chat.addNewConversationBlockWithId('draft-1') })
        await act(async () => { result.current.chat.generateResponsesStream('draft-1') })

        await loadOlder(result)
        expect(mockGet).toHaveBeenCalledTimes(2)
        expect(result.current.older.hasFailed).toBe(true)
        expect(result.current.chat.conversationBlockList).toHaveLength(26)
    })

    test('nor when one is sent while the chat is on its way: Try again opens it anew later', async () => {
        const anew = later<ReturnType<typeof page>>()
        mockGet.mockResolvedValueOnce(page(51, 75)).mockRejectedValueOnce(failure(400)).mockReturnValueOnce(anew.promise)
            .mockResolvedValueOnce(page(52, 76))
        mockGenerate.mockResolvedValue(undefined)
        const { result } = setUp()
        await open(result)
        act(() => { void result.current.older.loadOlderTurns() })
        await act(async () => undefined)
        await send(result, 'Sent meanwhile')

        await act(async () => anew.resolve(page(51, 75)))
        expect(prompts(result)).toEqual([...prompts(result).slice(0, 25), 'Sent meanwhile'])
        expect(result.current.older).toMatchObject({ hasFailed: true, isLoading: false })

        await loadOlder(result)
        expect(prompts(result)).toHaveLength(25)
        expect(numbers(result)[24]).toBe('76')
        expect(result.current.older.hasFailed).toBe(false)
    })
})

describe('a chat asked for twice as the page starts', () => {
    test('the second answer does not take away a turn sent since the first', async () => {
        const second = later<ReturnType<typeof page>>()
        mockGet.mockResolvedValueOnce(page(51, 75)).mockReturnValueOnce(second.promise)
        mockGenerate.mockImplementation(() => new Promise(() => undefined))
        const { result } = setUp()
        await act(async () => {
            void result.current.chat.loadConversation('c1')
            void result.current.chat.loadConversation('c1')
        })
        const { opening } = result.current.older
        await send(result, 'Sent at once')

        await act(async () => second.resolve(page(51, 75)))
        expect(prompts(result)).toHaveLength(26)
        expect(prompts(result)[25]).toBe('Sent at once')
        expect(result.current.older.opening).toBe(opening)
    })

    test('nor the older turns loaded since the first', async () => {
        const second = later<ReturnType<typeof page>>()
        mockGet.mockResolvedValueOnce(page(51, 75)).mockReturnValueOnce(second.promise).mockResolvedValueOnce(page(26, 50))
        const { result } = setUp()
        await act(async () => {
            void result.current.chat.loadConversation('c1')
            void result.current.chat.loadConversation('c1')
        })
        await loadOlder(result)

        await act(async () => second.resolve(page(51, 75)))
        expect(numbers(result)[0]).toBe('26')
        expect(result.current.older.older).toEqual(before(25))
    })

    test('one of another chat still opens it', async () => {
        const other = later<ReturnType<typeof page>>()
        mockGet.mockResolvedValueOnce(page(51, 75)).mockReturnValueOnce(other.promise)
        mockGenerate.mockResolvedValue(undefined)
        const { result } = setUp()
        await open(result)
        act(() => { void result.current.chat.loadConversation('c2') })
        await send(result, 'Sent before leaving')

        await act(async () => other.resolve(page(1, 2, { conversationId: 'c2' })))
        expect(result.current.chat.conversationId).toBe('c2')
        expect(prompts(result)).toEqual(['Question 1', 'Question 2'])
    })
})

describe('a reply being written', () => {
    test('one that finishes while an older page loads is whole, after all the turns', async () => {
        const slow = later<unknown>()
        const reply = later<void>()
        let write!: (chunk: string) => void
        mockGet.mockResolvedValueOnce(page(51, 75)).mockReturnValueOnce(slow.promise)
        mockGenerate.mockImplementation((...args: any[]) => {
            args[3]?.({ conversationId: 'c1', messageId: 'p-76', responseMessageId: 'r-76' })
            write = args[2]
            write('Half')
            return reply.promise
        })
        const { result } = setUp()
        await open(result)
        act(() => { result.current.chat.addNewConversationBlockWithId('draft-1') })
        await act(async () => { result.current.chat.generateResponsesStream('draft-1') })
        await act(async () => { result.current.older.loadOlderTurns() })

        await act(async () => { write(' and whole'); reply.resolve() })
        await act(async () => slow.resolve(page(26, 50)))
        const blocks = result.current.chat.conversationBlockList
        expect(blocks).toHaveLength(51)
        expect(blocks[0].conversationBlockId).toBe('block-r-26')
        expect(blocks[50]).toMatchObject({ isLoading: false, responseMessages: [{ messageId: 'r-76', text: 'Half and whole' }] })
    })

    test('one still written when the page comes in goes on in its place', async () => {
        let write!: (chunk: string) => void
        const reply = later<void>()
        mockGet.mockResolvedValueOnce(page(51, 75)).mockResolvedValueOnce(page(26, 50))
        mockGenerate.mockImplementation((...args: any[]) => {
            args[3]?.({ conversationId: 'c1', messageId: 'p-76', responseMessageId: 'r-76' })
            write = args[2]
            write('Half')
            return reply.promise
        })
        const { result } = setUp()
        await open(result)
        act(() => { result.current.chat.addNewConversationBlockWithId('draft-1') })
        await act(async () => { result.current.chat.generateResponsesStream('draft-1') })
        await loadOlder(result)
        await act(async () => { write(' and whole'); reply.resolve() })
        expect(result.current.chat.conversationBlockList[50].responseMessages[0].text).toBe('Half and whole')
    })

    test('a dropped connection looks for the saved reply on the newest page only', async () => {
        jest.useFakeTimers()
        try {
            mockGet.mockResolvedValueOnce(page(51, 75)).mockResolvedValue(page(52, 76))
            mockGenerate.mockImplementation((...args: any[]) => {
                args[3]?.({ conversationId: 'c1', messageId: 'p-76', responseMessageId: 'r-76' })
                return Promise.reject(new StreamTruncatedError('Connection lost'))
            })
            const { result } = setUp()
            await open(result)
            act(() => { result.current.chat.addNewConversationBlockWithId('draft-1') })
            mockGet.mockClear()
            await act(async () => { result.current.chat.generateResponsesStream('draft-1') })
            await act(async () => { jest.advanceTimersByTime(5000) })

            expect(mockGet.mock.calls).toEqual([['token', 'c1']])
            const blocks = result.current.chat.conversationBlockList
            expect(blocks).toHaveLength(26)
            expect(blocks[25].responseMessages[0].text).toBe('Answer 76')
        } finally {
            jest.useRealTimers()
        }
    })
})

describe('the outline of a chat in parts', () => {
    const lines = [{ promptMessageId: 'p-1', responseMessageIds: ['r-1'], preview: 'Question 1' }]

    test('is loaded once for each opening, and after a failure again', async () => {
        mockGet.mockResolvedValue(page(51, 75))
        mockOutline.mockRejectedValueOnce(failure(500)).mockResolvedValue(lines)
        const { result } = setUp()
        await open(result)
        const ask = () => act(async () => { await result.current.older.loadOutline() })

        await ask()
        expect(result.current.older.outline).toBeNull()
        await ask()
        await ask()
        expect(mockOutline.mock.calls).toEqual([['token', 'c1'], ['token', 'c1']])
        expect(result.current.older.outline).toEqual(lines)

    })

    test('is asked for again when its chat loads anew: the Outline may be open over it', async () => {
        const anew = later<unknown>()
        mockGet.mockResolvedValue(page(51, 75))
        mockOutline.mockResolvedValueOnce(lines).mockReturnValueOnce(anew.promise)
        const { result } = setUp()
        await open(result)
        await open(result)
        expect(mockOutline).not.toHaveBeenCalled()

        await act(async () => { await result.current.older.loadOutline() })
        await open(result)
        expect(mockOutline).toHaveBeenCalledTimes(2)
        await act(async () => anew.resolve([{ ...lines[0], preview: 'Question 1, anew' }]))
        expect(result.current.older.outline?.[0].preview).toBe('Question 1, anew')

        mockGet.mockResolvedValue(page(51, 75, { conversationId: 'c2' }))
        await open(result, 'c2')
        expect(result.current.older.outline).toBeNull()
        expect(mockOutline).toHaveBeenCalledTimes(2)
    })

    test('is not asked for when every turn is loaded', async () => {
        mockGet.mockResolvedValue(page(1, 25))
        const { result } = setUp()
        await open(result)
        await act(async () => { await result.current.older.loadOutline() })
        expect(mockOutline).not.toHaveBeenCalled()
    })

    test('of a chat that was left is dropped', async () => {
        const slow = later<unknown>()
        mockGet.mockResolvedValueOnce(page(51, 75)).mockResolvedValueOnce(page(11, 12, { conversationId: 'c2' }))
        mockOutline.mockReturnValue(slow.promise)
        const { result } = setUp()
        await open(result)
        await act(async () => { result.current.older.loadOutline() })
        await open(result, 'c2')
        await act(async () => slow.resolve(lines))
        expect(result.current.older.outline).toBeNull()
    })
})

describe('Regenerate names the question it answers', () => {
    const fail = () => mockGenerate.mockRejectedValue(new StreamGenerationError('Busy'))
    const again = async (result: Chat, blockId: string) => {
        act(() => { void result.current.chat.generateResponsesStream(blockId, undefined, undefined, 'OPENAI' as any) })
        await act(async () => undefined)
    }
    const named = () => mockGenerate.mock.calls.map(call => call[1].regenerateMessageId)

    beforeEach(() => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined)
        mockGenerate.mockReset()
    })

    test('of a chat of one turn, also after a try that failed', async () => {
        mockGet.mockResolvedValue(page(1, 1))
        fail()
        const { result } = setUp()
        await open(result)
        await again(result, 'block-r-1')
        await again(result, 'block-r-1')
        expect(named()).toEqual(['p-1', 'p-1'])
    })

    test('of a turn sent from this page, also after a try that failed', async () => {
        mockGet.mockResolvedValue(page(1, 1))
        mockGenerate.mockImplementationOnce(async (...args: any[]) => {
            args[3]?.({ conversationId: 'c1', messageId: 'p-2', responseMessageId: 'r-2' })
        })
        fail()
        const { result } = setUp()
        await open(result)
        await send(result, 'Question 2')
        await again(result, 'sent-1')
        await again(result, 'sent-1')
        expect(named()).toEqual([undefined, 'p-2', 'p-2'])
    })

    test('of a turn that has no reply', async () => {
        mockGet.mockResolvedValue(page(1, 1, { blocks: [turn(1, { responseMessages: [] })] }))
        fail()
        const { result } = setUp()
        await open(result)
        await again(result, 'block-r-1')
        expect(named()).toEqual(['p-1'])
    })
})

test('a turn asked for stays asked for when its chat loads again, and not when another opens', async () => {
    mockGet.mockResolvedValueOnce(page(51, 75)).mockResolvedValueOnce(page(51, 75)).mockResolvedValueOnce(page(1, 2, { conversationId: 'c2' }))
    const { result } = setUp()
    await open(result)
    act(() => result.current.older.seekTurn({ number: 3 }))
    await open(result)
    expect(result.current.older.soughtTurn).toEqual({ number: 3 })
    await open(result, 'c2')
    expect(result.current.older.soughtTurn).toBeNull()
})

/** The owner's own chat, shared by link as well: without a token the server answers with a guest's copy of it. */
describe('a chat its owner also shared by link', () => {
    const lines = [{ promptMessageId: 'p-1', responseMessageIds: ['r-1'], preview: 'Question 1' }]
    const usage = [{ aiVendor: 'OPENAI', model: 'gpt-4', turns: 50, totalTokens: 9000, costUsd: 1.5 }]
    const inPassing = Object.assign(new Error('Timeout'), { error: 'timeout' })
    const ended = Object.assign(new Error('Login required'), { error: 'login_required' })

    /** Longer than all the quiet retries. */
    const waitOut = async () => {
        for (let i = 0; i < 20; i++) await act(async () => { jest.advanceTimersByTime(500) })
    }
    /** What must not change on screen: the turns, as they are, what is said to lie before them, and the owner's place. */
    const onScreen = (result: Chat) => ({
        turns: result.current.chat.conversationBlockList,
        older: result.current.older.older,
        role: result.current.chat.conversationRole,
    })
    const openWithDraft = async () => {
        const { result, rerender } = setUp('/chat/c1')
        await open(result)
        act(() => { result.current.chat.addNewConversationBlockWithId('draft-1') })
        const before = onScreen(result)
        expect(before).toMatchObject({ older: { turns: 50, usage }, role: 'OWNER' })
        expect(before.turns).toHaveLength(26)
        return { result, rerender, before }
    }
    const expectUntouched = (result: Chat, before: ReturnType<typeof onScreen>) => {
        const now = onScreen(result)
        expect(now).toEqual(before)
        now.turns.forEach((shown, i) => expect(shown).toBe(before.turns[i]))
        expect(mockShowToast).not.toHaveBeenCalled()
        expect(mockNavigate).not.toHaveBeenCalled()
        for (const [token] of [...mockGet.mock.calls, ...mockOutline.mock.calls]) expect(token).toBe('token')
    }

    beforeEach(() => {
        jest.useFakeTimers()
        jest.spyOn(console, 'error').mockImplementation(() => undefined)
        mockGet.mockImplementation(async (token: string, _id: string, cursor?: string) => {
            const answer = cursor ? page(26, 50) : page(51, 75)
            return token
                ? { ...answer, older: { ...answer.older, usage } }
                : { ...answer, role: 'VIEW', older: { ...answer.older, usage: [] } }
        })
        mockOutline.mockImplementation(async (token: string) => (token ? lines : []))
    })
    afterEach(() => jest.useRealTimers())

    test('an older page waits for the token; without one the chat stays as it is, and Try again loads the page', async () => {
        const { result, before } = await openWithDraft()
        mockGetToken.mockRejectedValue(inPassing)
        act(() => { void result.current.older.loadOlderTurns() })
        await act(async () => undefined)
        expect(result.current.older).toMatchObject({ isLoading: true, hasFailed: false })
        await waitOut()

        expect(result.current.older).toMatchObject({ isLoading: false, hasFailed: true, refusal: null, needsSignIn: false })
        expectUntouched(result, before)
        expect(mockLogin).not.toHaveBeenCalled()

        mockGetToken.mockReset()
        mockGetToken.mockRejectedValueOnce(inPassing).mockResolvedValue('token')
        act(() => { void result.current.older.loadOlderTurns() })
        await waitOut()
        expect(result.current.chat.conversationBlockList).toHaveLength(51)
        expect(result.current.older).toMatchObject({ hasFailed: false, older: { turns: 25, usage } })
        expect(result.current.chat.conversationBlockList[50].conversationBlockId).toBe('draft-1')
    })

    test('the outline is asked for with a token only, and can be asked for again', async () => {
        const { result, before } = await openWithDraft()
        mockGetToken.mockRejectedValue(inPassing)
        act(() => { void result.current.older.loadOutline() })
        await waitOut()
        expect(result.current.older.outline).toBeNull()
        expect(mockOutline).not.toHaveBeenCalled()
        expectUntouched(result, before)

        mockGetToken.mockResolvedValue('token')
        await act(async () => { await result.current.older.loadOutline() })
        expect(result.current.older.outline).toEqual(lines)
        expectUntouched(result, before)
    })

    test('it opens with the token of a later try, as the owner sees it', async () => {
        mockGetToken.mockRejectedValueOnce(inPassing).mockRejectedValueOnce(inPassing)
        const { result } = setUp('/chat/c1')
        act(() => { void result.current.chat.loadConversation('c1') })
        await waitOut()
        expect(mockGet.mock.calls).toEqual([['token', 'c1']])
        expect(onScreen(result)).toMatchObject({ older: { usage }, role: 'OWNER' })
    })

    test('without a token it doesn\'t open, says so, and opens by Try again', async () => {
        mockGetToken.mockRejectedValue(inPassing)
        const { result } = setUp('/chat/c1')
        act(() => { void result.current.chat.loadConversation('c1') })
        await waitOut()
        expect(mockGet).not.toHaveBeenCalled()
        expect(result.current.chat.openFailure).toEqual({ message: expect.stringMatching(/sign-in couldn't be checked/), canRetry: true, madeAt: expect.any(Number) })
        expect(mockShowToast).not.toHaveBeenCalled()
        expect(mockLogin).not.toHaveBeenCalled()

        act(() => { void result.current.chat.loadConversation('c1') })
        await waitOut()
        expect(result.current.chat.openFailure).not.toBeNull()

        mockGetToken.mockResolvedValue('token')
        await open(result)
        expect(result.current.chat.openFailure).toBeNull()
        expect(onScreen(result)).toMatchObject({ older: { usage }, role: 'OWNER' })
    })

    test('opened again without a token, it stays on screen with the prompt being written', async () => {
        const { result, before } = await openWithDraft()
        mockGetToken.mockRejectedValue(inPassing)
        act(() => { void result.current.chat.loadConversation('c1') })
        await waitOut()
        expect(result.current.chat.openFailure).toBeNull()
        expectUntouched(result, before)
    })

    test('a token of a chat that was left is not asked for again', async () => {
        const { result } = await openWithDraft()
        mockGetToken.mockClear()
        mockGetToken.mockRejectedValueOnce(inPassing)
        act(() => { void result.current.chat.loadConversation('c2') })
        await waitOut()
        expect(mockGetToken).toHaveBeenCalledTimes(1)
        expect(result.current.chat).toMatchObject({ conversationId: 'c1', openFailure: null })
    })

    test('once the session has ended, an older page is asked for no more, and the next call leads to the sign-in', async () => {
        const { result, before } = await openWithDraft()
        mockGetToken.mockClear()
        mockGetToken.mockRejectedValue(ended)
        await loadOlder(result)
        expect(mockGetToken).toHaveBeenCalledTimes(1)
        expect(result.current.older).toMatchObject({ hasFailed: true, needsSignIn: true, refusal: null })
        // The sign-in leaves the page: the prompt being written would go with it unasked
        expect(mockLogin).not.toHaveBeenCalled()
        expectUntouched(result, before)

        await loadOlder(result)
        expect(mockLogin.mock.calls).toEqual([[{ appState: { returnTo: window.location.pathname } }]])
        expect(mockGetToken).toHaveBeenCalledTimes(1)
        expect(result.current.older).toMatchObject({ hasFailed: true, needsSignIn: true })
        expectUntouched(result, before)
    })

    test('nor is it read as a guest\'s after this page has signed out', async () => {
        const { result, rerender, before } = await openWithDraft()
        mockIsSignedIn = false
        rerender()
        await act(async () => { await result.current.older.loadOutline() })
        await loadOlder(result)
        expect(result.current.older).toMatchObject({ outline: null, hasFailed: true, needsSignIn: true })
        expectUntouched(result, before)
    })

    test('opening it after the session has ended leads to the sign-in, not to "no access"', async () => {
        mockGetToken.mockRejectedValue(ended)
        const { result } = setUp('/chat/c1')
        await open(result)
        expect(mockGetToken).toHaveBeenCalledTimes(1)
        expect(mockLogin.mock.calls).toEqual([[{ appState: { returnTo: window.location.pathname } }]])
        expect(mockGet).not.toHaveBeenCalled()
        expect(mockShowToast).not.toHaveBeenCalled()
        expect(mockNavigate).not.toHaveBeenCalled()
        expect(result.current.chat.openFailure).toBeNull()
    })

    test('a guest reads all of it without a token', async () => {
        mockIsSignedIn = false
        const { result } = setUp('/chat/c1')
        await open(result)
        await act(async () => { await result.current.older.loadOutline() })
        await loadOlder(result)
        expect(mockGet.mock.calls).toEqual([['', 'c1'], ['', 'c1', 'before-51']])
        expect(mockOutline.mock.calls).toEqual([['', 'c1']])
        expect(result.current.chat.conversationBlockList).toHaveLength(50)
        expect(result.current.older).toMatchObject({ hasFailed: false, outline: [] })
        expect(mockGetToken).not.toHaveBeenCalled()
        expect(mockLogin).not.toHaveBeenCalled()
    })
})
