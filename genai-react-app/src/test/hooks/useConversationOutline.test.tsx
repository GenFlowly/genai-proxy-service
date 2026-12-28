import React from 'react'
import { act, renderHook } from '@testing-library/react'
import { useConversationOutline } from '../../hooks/useConversationOutline'
import { OlderTurnsContext, OlderTurnsContextValue } from '../../context/OlderTurnsContext'

const mockConversation = jest.fn()
const mockUI = jest.fn()
jest.mock('../../context/ConversationContext', () => ({
    useConversation: () => mockConversation(),
    useConversationUI: () => mockUI(),
}))
jest.mock('../../hooks/useVendorDisplayNames', () => ({
    useVendorDisplayNames: () => (id: string) => ({ OPENAI: 'OpenAI', CLAUDE: 'Anthropic' } as Record<string, string>)[id] ?? id,
}))

const block = (id: string, overrides: Record<string, unknown> = {}) => ({
    conversationBlockId: id,
    prompt: `Prompt ${id}`,
    responseMessages: [],
    isLoading: false,
    status: 'resolved',
    ...overrides,
})

const msg = (vendor: string) => ({ messageId: `${vendor}-m`, text: 'x', aiVendor: vendor })

describe('useConversationOutline', () => {
    beforeEach(() => mockUI.mockReturnValue({ activeViewportItem: null }))

    test('numbers the sent turns and leaves out the empty editor block', () => {
        const today = new Date()
        today.setHours(10, 34, 0, 0)
        mockConversation.mockReturnValue({
            conversationBlockList: [
                block('b1', { responseMessages: [msg('CLAUDE')], sentAt: today.getTime() }),
                block('b2', { responseMessages: [msg('CLAUDE'), msg('OPENAI')] }),
                block('b3', { status: 'draft', prompt: '' }),
            ],
        })
        const { result } = renderHook(() => useConversationOutline())

        expect(result.current.items.map(i => [i.id, i.number, i.prompt])).toEqual([
            ['b1', 1, 'Prompt b1'],
            ['b2', 2, 'Prompt b2'],
        ])
        expect(result.current.items[0].meta).toMatch(/^1 response · Anthropic · \d{2}:34/)
        expect(result.current.items[1].meta).toBe('2 responses · Anthropic, OpenAI')
        expect(result.current.currentId).toBe('b2')
    })

    test('a streaming turn shows its vendors with the generating flag', () => {
        mockConversation.mockReturnValue({
            conversationBlockList: [block('b1', { status: 'draft', isLoading: true, responseMessages: [msg('OPENAI')] })],
        })
        const { result } = renderHook(() => useConversationOutline())
        expect(result.current.items[0]).toMatchObject({ isGenerating: true, meta: 'OpenAI' })
    })

    test('an older turn shows its date as well as the time', () => {
        mockConversation.mockReturnValue({
            conversationBlockList: [block('b1', { responseMessages: [msg('OPENAI')], sentAt: Date.UTC(2026, 8, 19, 13, 58) })],
        })
        const { result } = renderHook(() => useConversationOutline())
        expect(result.current.items[0].meta).toMatch(/2026/)
    })

    test('the turn in view is the current one when it is a turn', () => {
        mockConversation.mockReturnValue({ conversationBlockList: [block('b1'), block('b2')] })
        mockUI.mockReturnValue({ activeViewportItem: { blockId: 'b1', type: 'response' } })
        expect(renderHook(() => useConversationOutline()).result.current.currentId).toBe('b1')

        mockUI.mockReturnValue({ activeViewportItem: { blockId: 'draft', type: 'request' } })
        expect(renderHook(() => useConversationOutline()).result.current.currentId).toBe('b2')
    })

    test('a new chat has no turns and no current turn', () => {
        mockConversation.mockReturnValue({ conversationBlockList: [block('conv-default', { status: 'draft', prompt: '' })] })
        const { result } = renderHook(() => useConversationOutline())
        expect(result.current.items).toEqual([])
        expect(result.current.currentId).toBeNull()
    })

    test('scrollToTurn brings the turn\'s block into view', () => {
        mockConversation.mockReturnValue({ conversationBlockList: [block('b1')] })
        const target = document.createElement('div')
        target.className = 'conversation-block-item'
        target.setAttribute('data-block-id', 'b1')
        target.scrollIntoView = jest.fn()
        document.body.appendChild(target)

        const { result } = renderHook(() => useConversationOutline())
        act(() => result.current.scrollToTurn('b1'))
        expect(target.scrollIntoView).toHaveBeenCalledWith({ behavior: 'smooth', block: 'start' })

        act(() => result.current.scrollToTurn('missing'))
        target.remove()
    })

    describe('of a chat with turns that are not loaded', () => {
        const seekTurn = jest.fn()
        const loadOutline = jest.fn()
        const line = (n: number) => ({ promptMessageId: `p-${n}`, responseMessageIds: [`r-${n}`], preview: `Question ${n}` })
        const renderPaged = (context: Partial<OlderTurnsContextValue> = {}) => {
            const value = {
                older: { cursor: 'c', turns: 3, usage: [] }, isPaged: true, outline: null, seekTurn, loadOutline, ...context,
            } as unknown as OlderTurnsContextValue
            return renderHook(() => useConversationOutline(), {
                wrapper: ({ children }: { children: React.ReactNode }) => (
                    <OlderTurnsContext.Provider value={value}>{children}</OlderTurnsContext.Provider>
                ),
            })
        }
        beforeEach(() => mockConversation.mockReturnValue({
            conversationBlockList: [block('b4', { responseMessages: [msg('OPENAI')] }), block('b5'), block('draft', { status: 'draft', prompt: '' })],
        }))

        test('every turn is listed and numbered at once, the current one by its place in the whole chat', () => {
            mockUI.mockReturnValue({ activeViewportItem: { blockId: 'b4', type: 'response' } })
            const { result } = renderPaged()
            expect(result.current.items.map(i => [i.number, i.prompt])).toEqual([
                [1, '…'], [2, '…'], [3, '…'], [4, 'Prompt b4'], [5, 'Prompt b5'],
            ])
            expect(result.current.items.findIndex(i => i.id === result.current.currentId)).toBe(3)
            expect(new Set(result.current.items.map(i => i.id)).size).toBe(5)
        })

        test('their prompts come with the outline, which opening the Outline asks for', () => {
            const { result } = renderPaged({ outline: [1, 2, 3, 4, 5].map(line) })
            expect(result.current.items.map(i => i.prompt)).toEqual(['Question 1', 'Question 2', 'Question 3', 'Prompt b4', 'Prompt b5'])
            expect(result.current.items[0].meta).toBe('1 response')

            expect(loadOutline).not.toHaveBeenCalled()
            act(() => result.current.openOutline())
            expect(loadOutline).toHaveBeenCalledTimes(1)
        })

        test('one the outline has without its prompt keeps its number and a stand-in', () => {
            const { result } = renderPaged({ outline: [line(1), { ...line(2), preview: '' }, line(3)] })
            expect(result.current.items.slice(0, 3).map(i => [i.number, i.prompt, i.meta])).toEqual([
                [1, 'Question 1', '1 response'], [2, '…', '1 response'], [3, 'Question 3', '1 response'],
            ])
        })

        test('jumping to one that is not loaded asks for it, by its message when that is known', () => {
            const { result } = renderPaged()
            act(() => result.current.scrollToTurn(result.current.items[1].id))
            expect(seekTurn).toHaveBeenLastCalledWith({ number: 2 })

            const named = renderPaged({ outline: [1, 2, 3, 4, 5].map(line) }).result
            act(() => named.current.scrollToTurn(named.current.items[1].id))
            expect(seekTurn).toHaveBeenLastCalledWith({ messageId: 'p-2' })
        })

        test('jumping to a loaded one goes the same way while a page can come in above it', () => {
            const { result } = renderPaged()
            act(() => result.current.scrollToTurn('b5'))
            expect(seekTurn).toHaveBeenLastCalledWith({ number: 5 })

            seekTurn.mockClear()
            const loaded = renderPaged({ older: null }).result
            expect(loaded.current.items.map(i => i.number)).toEqual([1, 2])
            act(() => loaded.current.scrollToTurn('b5'))
            expect(seekTurn).not.toHaveBeenCalled()
        })
    })
})
