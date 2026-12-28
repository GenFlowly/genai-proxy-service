import { AIVendor } from '../../constants/vendors'
import { getConversation } from '../../services/conversationService'
import { getCustomerConversations } from '../../services/conversationHistoryService'
import { findLostTurn, LostTurn } from '../../services/lostTurnService'

jest.mock('../../services/conversationService')
jest.mock('../../services/conversationHistoryService')

const chats = getConversation as jest.Mock
const list = getCustomerConversations as jest.Mock
const SENT_AT = Date.parse('2026-12-28T10:00:00Z')

const reply = (messageId: string, text = '', aiVendor = AIVendor.OPENAI, more: object = {}) => ({ messageId, text, aiVendor, ...more })
const running = (messageId: string, previousMessageId?: string, aiVendor = AIVendor.OPENAI) => reply(messageId, '', aiVendor, { isLoading: true, previousMessageId })
const block = (prompt: string, ...responseMessages: object[]) => ({ prompt, responseMessages })
const chat = (conversationId: string, blocks: object[], pendingRuns: { messageId: string; runId: string }[] = [], pendingRunId: string | null = pendingRuns[0]?.runId ?? null) =>
    ({ conversationId, blocks, pendingRuns, pendingRunId })
const turn = (over: Partial<LostTurn> = {}): LostTurn => ({
    conversationId: 'c1', space: 'chat', prompt: 'Go on', attachmentIds: [], customerId: 'CU-1', vendor: AIVendor.OPENAI, sentAt: SENT_AT,
    knownConversationIds: new Set(['old']), shownMessageIds: new Set(['r1']), sameWordsSentAt: [], siblingsAtWork: false, replaced: [], ...over,
})
const summary = (conversationId: string, createdAt: string | null = '2026-12-28T10:00:01Z') => ({ conversationId, createdAt })

const pass = async (ms: number) => {
    for (let i = 0; i < 10; i++) await Promise.resolve()
    jest.advanceTimersByTime(ms)
    for (let i = 0; i < 10; i++) await Promise.resolve()
}

const look = async (lost: LostTurn, signal?: AbortSignal) => {
    const found = findLostTurn(async () => 'token', lost, signal)
    await pass(3000)
    return found
}

describe('findLostTurn', () => {
    beforeEach(() => {
        jest.useFakeTimers()
        jest.spyOn(console, 'warn').mockImplementation(() => { })
        chats.mockReset()
        list.mockReset()
    })
    afterEach(() => {
        jest.useRealTimers()
        jest.restoreAllMocks()
    })

    test('the reply that is being made, with its run', async () => {
        chats.mockResolvedValue(chat('c1', [block('Hi', reply('r1', 'Hello')), block('Go on', running('r2', 'u2'))], [{ messageId: 'r2', runId: 'run-2' }]))
        expect(await look(turn())).toMatchObject({ conversationId: 'c1', reply: { messageId: 'r2', previousMessageId: 'u2' }, runId: 'run-2' })
        expect(chats).toHaveBeenCalledTimes(1)
    })

    test("the saved reply of this model, not another's", async () => {
        chats.mockResolvedValue(chat('c1', [block('Go on', reply('r3', 'Another says', AIVendor.CLAUDE), reply('r2', 'Done'))]))
        expect(await look(turn())).toMatchObject({ reply: { messageId: 'r2', text: 'Done' } })
        chats.mockResolvedValue(chat('c1', [block('Go on', reply('r3', 'Another says', AIVendor.CLAUDE))]))
        expect(await look(turn())).toBeNull()
    })

    test('the answer the page showed before to the same words is not the reply', async () => {
        chats.mockResolvedValue(chat('c1', [block('Go on', reply('r1', 'Earlier'))]))
        expect(await look(turn())).toBeNull()
    })

    describe('a reply made again', () => {
        const old = (more: object = {}) => reply('r1', 'Earlier', AIVendor.OPENAI, { previousMessageId: 'u1', ...more })
        const again = (over: Partial<LostTurn> = {}) => turn({ messageId: 'u1', replaced: [{ messageId: 'r1', text: 'Earlier' }], ...over })
        const other = { ...reply('x1', 'Grok says', AIVendor.CLAUDE), previousMessageId: 'u1' }

        test('with the id of the one it replaces, only another text is new', async () => {
            chats.mockResolvedValue(chat('c1', [block('Go on', old())]))
            expect(await look(again())).toBeNull()
            chats.mockResolvedValue(chat('c1', [block('Go on', old({ text: 'Later' }))]))
            expect(await look(again())).toEqual({ conversationId: 'c1', reply: expect.objectContaining({ messageId: 'r1', text: 'Later' }) })
        })

        test('after a try that failed or was stopped, any text that the page showed under that id is the one from before', async () => {
            const tried = again({ replaced: [{ messageId: 'r1', text: 'Earlier' }, { messageId: 'r1', text: 'Lat' }] })
            for (const text of ['Earlier', 'Lat']) {
                chats.mockResolvedValue(chat('c1', [block('Go on', old({ text }))]))
                expect(await look(tried)).toBeNull()
            }
            chats.mockResolvedValue(chat('c1', [block('Go on', old({ text: 'Later' }))]))
            expect(await look(tried)).toMatchObject({ reply: { text: 'Later' } })
        })

        test('that is still being made under that id: the server names only its run', async () => {
            chats.mockResolvedValue(chat('c1', [block('Go on', other, old())], [], 'run-1'))
            expect(await look(again())).toMatchObject({ conversationId: 'c1', reply: { messageId: 'r1', previousMessageId: 'u1' }, runId: 'run-1' })
        })

        test.each<[string, object, Partial<LostTurn>]>([
            ['another model of the message is at work here too', chat('c1', [block('Go on', other, old())], [], 'run-1'), { siblingsAtWork: true }],
            ['it is the run of a reply that the server names', chat('c1', [block('Go on', old(), running('x2', 'u1', AIVendor.CLAUDE))], [{ messageId: 'x2', runId: 'run-1' }]), {}],
            ['another message came after it', chat('c1', [block('Go on', old()), block('And then', reply('r9', 'Then', AIVendor.OPENAI))], [], 'run-1'), {}],
        ])('a run is not taken for it when %s', async (_what, held, over) => {
            chats.mockResolvedValue(held)
            expect(await look(again(over))).toBeNull()
        })

        test('of an earlier message: its run is shown with the last one, under either id', async () => {
            const last = (id: string) => block('And then', reply('r9', 'Then'), running(id, 'u9'))
            const shownMessageIds = new Set(['r1', 'r9'])
            for (const id of ['r1', 'r1-again']) {
                chats.mockResolvedValue(chat('c1', [block('Go on', old()), last(id)], [{ messageId: id, runId: 'run-1' }]))
                expect(await look(again({ shownMessageIds }))).toMatchObject({ reply: { messageId: id, previousMessageId: 'u1' }, runId: 'run-1' })
            }
        })

        test('under an id of its own, beside the one from before', async () => {
            chats.mockResolvedValue(chat('c1', [block('Go on', old(), reply('r1-again', 'Later', AIVendor.OPENAI, { previousMessageId: 'u1' }))]))
            expect(await look(again())).toMatchObject({ reply: { messageId: 'r1-again', text: 'Later' } })
        })

        test('is looked for at its own message, not at a later one with the same words', async () => {
            const later = block('Go on', reply('r5', 'Something else', AIVendor.OPENAI, { previousMessageId: 'u5' }))
            chats.mockResolvedValue(chat('c1', [block('Go on', old({ text: 'Later' })), later]))
            expect(await look(again())).toMatchObject({ reply: { messageId: 'r1', text: 'Later' } })
            chats.mockResolvedValue(chat('c1', [later]))
            expect(await look(again())).toBeNull()
        })

        test('for the third time: the first answer, which the page shows no more, is not the new one', async () => {
            const second = reply('r2', 'Better', AIVendor.OPENAI, { previousMessageId: 'u1' })
            const thirdTime = again({ replaced: [{ messageId: 'r2', text: 'Better' }], shownMessageIds: new Set(['r1', 'r2']) })
            chats.mockResolvedValue(chat('c1', [block('Go on', old(), second)]))
            expect(await look(thirdTime)).toBeNull()
            chats.mockResolvedValue(chat('c1', [block('Go on', old(), second, reply('r3', 'Best', AIVendor.OPENAI, { previousMessageId: 'u1' }))]))
            expect(await look(thirdTime)).toMatchObject({ reply: { messageId: 'r3', text: 'Best' } })
        })

        test('after a try that failed: the page showed only the failure', async () => {
            chats.mockResolvedValue(chat('c1', [block('Go on', running('r1', 'u1'))], [{ messageId: 'r1', runId: 'run-1' }]))
            const failed = { messageId: 'resp-1-regen', text: '' }
            expect(await look(again({ replaced: [failed], shownMessageIds: new Set([failed.messageId]) }))).toMatchObject({ reply: { messageId: 'r1' }, runId: 'run-1' })
        })

        test('of a message that no reply is saved to: its run is shown with the last one', async () => {
            const asked = block('Hello there', reply('r8', 'Hi'))
            chats.mockResolvedValue(chat('c1', [block('Go on'), { ...asked, responseMessages: [...asked.responseMessages, running('r9', 'u8')] }], [{ messageId: 'r9', runId: 'run-9' }]))
            expect(await look(again({ replaced: [], shownMessageIds: new Set(['r8']) }))).toMatchObject({ reply: { messageId: 'r9', previousMessageId: 'u1' }, runId: 'run-9' })
            expect(await look(turn({ shownMessageIds: new Set(['r8']) }))).toBeNull()
        })

        test('while another device asks something new: the reply to that is not this one, the one under the old id is', async () => {
            const elsewhere = block('Tell me about cats', running('r9', 'u9'))
            chats.mockResolvedValue(chat('c1', [block('Go on', old()), elsewhere], [{ messageId: 'r9', runId: 'run-9' }]))
            expect(await look(again())).toBeNull()
            const both = { ...elsewhere, responseMessages: [...elsewhere.responseMessages, running('r1', 'u9')] }
            chats.mockResolvedValue(chat('c1', [block('Go on', old()), both], [{ messageId: 'r9', runId: 'run-9' }, { messageId: 'r1', runId: 'run-1' }]))
            expect(await look(again())).toMatchObject({ reply: { messageId: 'r1', previousMessageId: 'u1' }, runId: 'run-1' })
        })

        test('while another device asks something new, and another model is made again too, listed there under its old id', async () => {
            const elsewhere = block('Tell me about cats', running('r9', 'u9'), running('x1', 'u9', AIVendor.CLAUDE))
            chats.mockResolvedValue(chat('c1', [block('Go on', old(), other), elsewhere], [{ messageId: 'r9', runId: 'run-9' }, { messageId: 'x1', runId: 'run-x' }]))
            expect(await look(again({ shownMessageIds: new Set(['r1', 'x1']), siblingsAtWork: true }))).toBeNull()
        })

        describe('in a long chat that comes in parts', () => {
            const newest = [block('And then', reply('r9', 'Then'))]
            const shownMessageIds = new Set(['r1', 'r9'])
            const made = reply('r1-again', 'Later', AIVendor.OPENAI, { previousMessageId: 'u1' })
            const held = block('Go on', old(), made)
            /** The parts of the chat, the newest first: each but the last names the one before it. */
            const parts = (pages: object[][], pendingRuns: { messageId: string; runId: string }[] = []) => chats.mockImplementation(async (_token, id, cursor) => {
                const at = cursor ? Number(cursor) : 0
                return { ...chat(id, pages[at], at ? [] : pendingRuns), older: at + 1 < pages.length ? { cursor: String(at + 1), turns: 1, usage: [] } : null }
            })
            const read = () => chats.mock.calls.map(call => call[2])
            const elsewhere = block('Something else', reply('x5', 'Else', AIVendor.OPENAI, { previousMessageId: 'u5' }))

            test('saved in an older part: it reads back to the part that holds the message, and no further', async () => {
                parts([newest, [elsewhere], [held], [elsewhere]])
                expect(await look(again({ shownMessageIds }))).toEqual({ conversationId: 'c1', reply: expect.objectContaining({ messageId: 'r1-again', text: 'Later' }) })
                expect(read()).toEqual([undefined, '1', '2'])
            })

            test('the part that holds the message has only the reply from before: nothing is found', async () => {
                parts([newest, [block('Go on', old())], [elsewhere]])
                expect(await look(again({ shownMessageIds }))).toBeNull()
                expect(read()).toEqual([undefined, '1'])
            })

            test('it goes back ten parts, not eleven, and says nothing of a message that it did not reach', async () => {
                const before = (count: number) => Array.from({ length: count }, () => [elsewhere])
                parts([newest, ...before(9), [held], [elsewhere]])
                expect(await look(again({ shownMessageIds }))).toMatchObject({ reply: { messageId: 'r1-again' } })
                chats.mockClear()
                parts([newest, ...before(10), [held]])
                expect(await look(again({ shownMessageIds }))).toBeNull()
                expect(read()).toHaveLength(11)
            })

            test('nor of one that is in no part', async () => {
                parts([newest, [elsewhere]])
                expect(await look(again({ shownMessageIds }))).toBeNull()
                expect(read()).toEqual([undefined, '1'])
            })

            test('what the newest part tells is enough: its run, or the message itself', async () => {
                const last = block('And then', reply('r9', 'Then'), running('r1-again', 'u9'))
                parts([[last], [block('Go on', old())]], [{ messageId: 'r1-again', runId: 'run-1' }])
                expect(await look(again({ shownMessageIds }))).toMatchObject({ reply: { messageId: 'r1-again', previousMessageId: 'u1' }, runId: 'run-1' })
                parts([[block('Go on', old())], [elsewhere]])
                expect(await look(again())).toBeNull()
                expect(read()).toEqual([undefined, undefined])
            })

            test('a run of the chat that the server names no reply for belongs to the last message, not to this one', async () => {
                parts([newest, [block('Go on', old())]])
                const page = chats.getMockImplementation()!
                chats.mockImplementation(async (...args: unknown[]) => ({ ...await page(...args), ...(args[2] ? {} : { pendingRunId: 'run-9' }) }))
                expect(await look(again({ shownMessageIds }))).toBeNull()
            })

            test('a new message is in the newest part or nowhere', async () => {
                parts([newest, [held]])
                expect(await look(turn({ shownMessageIds: new Set(['r9']) }))).toBeNull()
                expect(read()).toEqual([undefined])
            })

            test('a part that cannot be read: nobody knows', async () => {
                parts([newest, [elsewhere], [held]])
                const page = chats.getMockImplementation()!
                chats.mockImplementation(async (...args: unknown[]) => {
                    if (args[2] === '2') throw new Error('network')
                    return page(...args)
                })
                expect(await look(again({ shownMessageIds }))).toBeNull()
            })

            test('stopped between two parts, it reads no further one', async () => {
                const stop = new AbortController()
                parts([newest, [elsewhere], [held]])
                const page = chats.getMockImplementation()!
                chats.mockImplementation(async (...args: unknown[]) => {
                    if (args[2] === '1') stop.abort()
                    return page(...args)
                })
                expect(await look(again({ shownMessageIds }), stop.signal)).toBeNull()
                expect(read()).toEqual([undefined, '1'])
            })
        })

        test('too large to be sent: under the old id nobody can tell it from the one before, under a new id it is the new one', async () => {
            const leftOut = { text: '', error: 'This reply is too large to show.' }
            chats.mockResolvedValue(chat('c1', [block('Go on', old(leftOut))]))
            expect(await look(again())).toBeNull()
            chats.mockResolvedValue(chat('c1', [block('Go on', old(), reply('r1-again', '', AIVendor.OPENAI, { previousMessageId: 'u1', error: leftOut.error }))]))
            expect(await look(again())).toMatchObject({ reply: { messageId: 'r1-again', error: leftOut.error } })
        })

        test('the stopped reply it replaces is not the new one, also when the server had more of it than the page', async () => {
            chats.mockResolvedValue(chat('c1', [block('Go on', old({ text: 'Earlier and more', stopReason: 'cancelled' }))]))
            expect(await look(again())).toBeNull()
        })
    })

    describe('the same words sent before', () => {
        const at = (seconds: number) => SENT_AT + seconds * 1000
        const sent = (seconds: number, ...replies: object[]) => ({ ...block('Go on', ...replies), sentAt: at(seconds) })
        const shown = block('Hi', reply('r1', 'Hello'))

        test('the answer to an earlier message is not the reply, also when the page never showed it', async () => {
            chats.mockResolvedValue(chat('c1', [block('Go on', reply('r0', 'Elsewhere')), block('Hi', reply('r1', 'Hello'))]))
            expect(await look(turn())).toBeNull()
        })

        test('and never answered on the page: the message whose time is nearer to this one', async () => {
            const again = turn({ sameWordsSentAt: [at(-20)] })
            chats.mockResolvedValue(chat('c1', [block('Hi', reply('r1', 'Hello')), sent(-19, reply('r2', 'To the first'))]))
            expect(await look(again)).toBeNull()
            chats.mockResolvedValue(chat('c1', [block('Hi', reply('r1', 'Hello')), sent(-19, reply('r2', 'To the first')), sent(1, reply('r3', 'To the second'))]))
            expect(await look(again)).toMatchObject({ reply: { messageId: 'r3' } })
            chats.mockResolvedValue(chat('c1', [block('Go on', reply('r2', 'Without a time'))]))
            expect(await look(again)).toBeNull()
        })

        test('and stopped: the reply that was stopped is not the new one, unless it is being made again', async () => {
            const stopped = reply('r2', 'So f', AIVendor.OPENAI, { stopReason: 'cancelled' })
            chats.mockResolvedValue(chat('c1', [block('Hi', reply('r1', 'Hello')), sent(-3, stopped)]))
            expect(await look(turn())).toBeNull()
            chats.mockResolvedValue(chat('c1', [block('Hi', reply('r1', 'Hello')), sent(-3, stopped)], [], 'run-2'))
            expect(await look(turn())).toMatchObject({ reply: { messageId: 'r2' }, runId: 'run-2' })
        })

        test('on another device while the page was behind: only a message that was sent when this one was', async () => {
            chats.mockResolvedValue(chat('c1', [shown, block('Tell me about cats', reply('r2', 'Cats')), sent(-7200, reply('r3', 'More about cats'))]))
            expect(await look(turn())).toBeNull()
            chats.mockResolvedValue(chat('c1', [shown, sent(-61, running('r3'))], [{ messageId: 'r3', runId: 'run-3' }]))
            expect(await look(turn())).toBeNull()
            chats.mockResolvedValue(chat('c1', [shown, sent(-59, reply('r3', 'More'))]))
            expect(await look(turn())).toMatchObject({ reply: { messageId: 'r3' } })
        })

        test('by somebody else in a shared chat, at the same time', async () => {
            const from = (customerId: string, messageId: string) => ({ ...sent(1, reply(messageId, `To ${customerId}`)), sender: { customerId } })
            chats.mockResolvedValue(chat('c1', [shown, from('CU-1', 'r2'), from('person-1', 'r3')]))
            expect(await look(turn())).toMatchObject({ reply: { messageId: 'r2' } })
            chats.mockResolvedValue(chat('c1', [shown, from('person-1', 'r3')]))
            expect(await look(turn())).toBeNull()
            expect(await look(turn({ customerId: null }))).toMatchObject({ reply: { messageId: 'r3' } })
        })

        test('with other files', async () => {
            const withFiles = (messageId: string, ...files: string[]) => ({ ...sent(1, reply(messageId, 'About it')), attachments: files.map(attachmentId => ({ attachmentId })) })
            chats.mockResolvedValue(chat('c1', [shown, withFiles('r2', 'A', 'B'), withFiles('r3', 'A'), withFiles('r4')]))
            expect(await look(turn({ attachmentIds: ['B', 'A'] }))).toMatchObject({ reply: { messageId: 'r2' } })
            expect(await look(turn({ attachmentIds: ['A'] }))).toMatchObject({ reply: { messageId: 'r3' } })
            expect(await look(turn())).toMatchObject({ reply: { messageId: 'r4' } })
            expect(await look(turn({ attachmentIds: ['B'] }))).toBeNull()
        })

        test('in a new chat: neither the chat of the stopped one nor that of the earlier sending', async () => {
            const first = turn({ conversationId: '', shownMessageIds: new Set() })
            list.mockResolvedValue({ conversations: [summary('stopped', '2026-12-28T09:59:50Z')] })
            chats.mockResolvedValue(chat('stopped', [block('Go on', reply('r2', 'So f', AIVendor.OPENAI, { stopReason: 'cancelled' }))]))
            expect(await look(first)).toBeNull()
            chats.mockResolvedValue(chat('stopped', [sent(-10)]))
            expect(await look({ ...first, sameWordsSentAt: [at(-11)] })).toBeNull()
            expect(await look({ ...first, sameWordsSentAt: [at(-30)] })).toEqual({ conversationId: 'stopped' })
        })
    })

    describe('the first message of a new chat', () => {
        const first = turn({ conversationId: '', shownMessageIds: new Set() })

        test('the chat it opened, also when no reply is in it yet', async () => {
            list.mockResolvedValue({ conversations: [summary('other'), summary('new')] })
            chats.mockImplementation(async (_token, id) => chat(id, [block(id === 'new' ? 'Go on' : 'Something else')]))
            expect(await look(first)).toEqual({ conversationId: 'new' })
            expect(list).toHaveBeenCalledWith('token', 5, null, 'chat')
        })

        test.each([
            ['the page knew it', summary('old'), [block('Go on')]],
            ['it is older than the message', summary('new', '2026-12-28T09:58:00Z'), [block('Go on')]],
            ['it says something else', summary('new'), [block('Hi')]],
            ['it goes on after the message', summary('new'), [block('Go on'), block('And then')]],
            ['it is a fork of an older one', summary('new'), [{ ...block('Go on', reply('r5', 'Yesterday', AIVendor.CLAUDE)), sentAt: SENT_AT - 86_400_000 }]],
        ])('not a chat when %s', async (_what, listed, blocks) => {
            list.mockResolvedValue({ conversations: [listed] })
            chats.mockResolvedValue(chat(listed.conversationId, blocks))
            expect(await look(first)).toBeNull()
        })

        test('nor one whose newest part holds that one message: it has older ones', async () => {
            list.mockResolvedValue({ conversations: [summary('new')] })
            chats.mockResolvedValue({ ...chat('new', [block('Go on')]), older: { cursor: '1', turns: 60, usage: [] } })
            expect(await look(first)).toBeNull()
        })
    })

    test('it looks once, and finds nothing when the server is still out of reach', async () => {
        chats.mockRejectedValue(new TypeError('Failed to fetch'))
        expect(await look(turn())).toBeNull()
        expect(chats).toHaveBeenCalledTimes(1)
    })

    test('it waits for the network, and a Stop ends the wait', async () => {
        const online = jest.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
        const controller = new AbortController()
        let ended: Error | null = null
        const found = findLostTurn(async () => 'token', turn(), controller.signal).catch(error => { ended = error })
        await pass(60_000)
        expect(chats).not.toHaveBeenCalled()
        expect(ended).toBeNull()
        controller.abort()
        await found
        expect(ended).toMatchObject({ name: 'AbortError' })
        online.mockRestore()
    })
})
