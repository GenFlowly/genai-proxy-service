import React from 'react'
import { act, renderHook } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { ConversationProvider, useConversation } from '../../context/ConversationContext'
import { getConversation } from '../../services/conversationService'
import { cancelGeneration } from '../../services/cancelGenerationService'
import { markConversationRead } from '../../services/conversationHistoryService'
import { reattachRun } from '../../services/reattachRunService'

// The same objects on every render, as the real contexts give them
const mockAuth = { customerId: 'user123', isAuthenticated: true, isSessionAuthenticated: true, getAccessTokenSilently: async () => 'token' }
const mockAI = {
    config: [{ aiVendor: 'OPENAI', model: 'gpt-4' }], setSupplementalText: () => undefined, customerInstructions: [], systemPrompt: '',
    setSystemPrompt: () => undefined, selectedInstructionId: null, setSelectedInstructionId: () => undefined, selectedAgentId: null,
}
const mockToast = { showToast: () => undefined }
jest.mock('../../context/AuthContext', () => ({ useAuth: () => mockAuth }))
jest.mock('../../context/AIContext', () => ({ useAI: () => mockAI }))
jest.mock('../../context/ToastContext', () => ({ useToast: () => mockToast }))
jest.mock('../../services/conversationService')
jest.mock('../../services/conversationHistoryService')
jest.mock('../../services/getAIUsageService')
jest.mock('../../services/cancelGenerationService')
jest.mock('../../services/reattachRunService')

const mockGet = getConversation as jest.Mock
const reattach = reattachRun as jest.Mock

const turn = (n: number, responseMessages: object[], sentAt: number) => ({
    conversationBlockId: `block-${n}`, promptMessageId: `p${n}`, prompt: `Question ${n}`, attachments: [], responseMessages,
    isLoading: false, status: 'resolved', sentAt,
})
const answer = (n: number) => ({ messageId: `r${n}`, previousMessageId: `p${n}`, text: `Answer ${n}`, aiVendor: 'GROK', model: 'grok-4.3' })
const chat = (last: object[], { age = 1000, ...more }: { age?: number; pendingRuns?: object[]; space?: string } = {}) => ({
    conversationId: 'a', blocks: [turn(1, [answer(1)], Date.now() - 600_000), turn(2, last, Date.now() - age)],
    older: null, title: 'Title', instructionId: null, role: 'OWNER', pendingRuns: [], space: 'chat', ...more,
})
const running = () => chat([{ ...answer(2), text: '', isLoading: true }], { pendingRuns: [{ messageId: 'r2', runId: 'run-2' }] })

async function open() {
    const { result, unmount } = renderHook(useConversation, {
        wrapper: ({ children }: { children: React.ReactNode }) => (
            <MemoryRouter initialEntries={['/chat/a']}><ConversationProvider>{children}</ConversationProvider></MemoryRouter>
        ),
    })
    await act(async () => { await result.current.loadConversation('a') })
    const last = () => result.current.conversationBlockList[result.current.conversationBlockList.length - 1]
    return { result, unmount, last }
}
const pass = async (ms: number) => {
    for (let gone = 0; gone < ms; gone += 100) await act(async () => { jest.advanceTimersByTime(100) })
}

describe('a chat opened before the reply to its newest message has started (UA-1001)', () => {
    beforeEach(() => {
        jest.useFakeTimers('modern')
        jest.spyOn(console, 'warn').mockImplementation(() => undefined)
        mockGet.mockReset()
        reattach.mockReset().mockImplementation(async (_token, _run, _chat, callbacks) => { callbacks.onDelta('Answer 2'); return true })
        ;(markConversationRead as jest.Mock).mockResolvedValue(undefined)
        ;(cancelGeneration as jest.Mock).mockReset().mockResolvedValue(undefined)
    })
    afterEach(() => {
        jest.useRealTimers()
        jest.restoreAllMocks()
    })

    test('it shows as on its way, and streams in once its run is listed', async () => {
        mockGet.mockResolvedValueOnce(chat([])).mockResolvedValueOnce(chat([])).mockImplementation(async () => running())
        const { last } = await open()
        expect(last()).toMatchObject({ isLoading: true, responseMessages: [{ aiVendor: 'GROK', model: 'grok-4.3', isLoading: true }] })

        await pass(2100)
        expect(last().isLoading).toBe(true)
        expect(reattach).not.toHaveBeenCalled()
        await pass(2100)

        expect(reattach.mock.calls.map(call => call[1])).toEqual(['run-2'])
        expect(last().responseMessages).toMatchObject([{ messageId: 'r2', text: 'Answer 2', isLoading: false }])
    })

    test('one that was saved meanwhile shows', async () => {
        mockGet.mockResolvedValueOnce(chat([])).mockImplementation(async () => chat([answer(2)]))
        const { last } = await open()
        await pass(2100)
        expect(last()).toMatchObject({ isLoading: false, responseMessages: [{ messageId: 'r2', text: 'Answer 2' }] })
    })

    test('a look that fails is not the last', async () => {
        mockGet.mockResolvedValueOnce(chat([])).mockRejectedValueOnce(new Error('offline')).mockImplementation(async () => chat([answer(2)]))
        const { last } = await open()
        await pass(4200)
        expect(last().responseMessages).toMatchObject([{ messageId: 'r2' }])
    })

    test('when none comes the page says so, and looks no more', async () => {
        mockGet.mockImplementation(async () => chat([]))
        const { last } = await open()
        await pass(40_000)
        expect(last()).toMatchObject({ isLoading: false, responseMessages: [] })
        const looks = mockGet.mock.calls.length
        await pass(40_000)
        expect(mockGet).toHaveBeenCalledTimes(looks)
    })

    test('an older message without a reply is left as it is', async () => {
        mockGet.mockImplementation(async () => chat([], { age: 31_000 }))
        const { last } = await open()
        await pass(10_000)
        expect(last()).toMatchObject({ isLoading: false, responseMessages: [] })
        expect(mockGet).toHaveBeenCalledTimes(1)
    })

    test('a Build turn is not waited for: its run was cut off on the Mac', async () => {
        mockGet.mockImplementation(async () => chat([], { space: 'build' }))
        const { last } = await open()
        expect(last()).toMatchObject({ isLoading: false, responseMessages: [] })
        await pass(10_000)
        expect(mockGet).toHaveBeenCalledTimes(1)
    })

    test('Stop cancels the run once there is one', async () => {
        mockGet.mockResolvedValueOnce(chat([])).mockResolvedValueOnce(running()).mockImplementation(async () => chat([{ ...answer(2), stopReason: 'cancelled' }]))
        const { result, last } = await open()
        act(() => result.current.stopGenerating(last().conversationBlockId))
        expect(last().responseMessages[0].isLoading).toBe(false)
        expect(cancelGeneration).not.toHaveBeenCalled()

        await pass(2100)

        expect(cancelGeneration).toHaveBeenCalledWith('token', 'r2')
        expect(last().responseMessages).toMatchObject([{ messageId: 'r2', stopReason: 'cancelled' }])
    })

    test('a page that was left looks no more', async () => {
        mockGet.mockImplementation(async () => chat([]))
        const { unmount } = await open()
        unmount()
        await pass(10_000)
        expect(mockGet).toHaveBeenCalledTimes(1)
    })
})
