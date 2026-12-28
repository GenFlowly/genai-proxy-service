import { AIVendor } from '../../constants/vendors'
import { getConversation } from '../../services/conversationService'
import { getCustomerConversations } from '../../services/conversationHistoryService'
import { findLostTurn, LostTurn } from '../../services/lostTurnService'

jest.mock('../../services/conversationService')
jest.mock('../../services/conversationHistoryService')

const chats = getConversation as jest.Mock
const list = getCustomerConversations as jest.Mock
const SENT_AT = Date.parse('2026-12-28T10:00:00Z')

const reply = (messageId: string, text = '', aiVendor = AIVendor.OPENAI) => ({ messageId, text, aiVendor })
const block = (prompt: string, ...responseMessages: object[]) => ({ prompt, responseMessages })
const chat = (conversationId: string, blocks: object[], pendingRuns: object[] = []) => ({ conversationId, blocks, pendingRuns })
const turn = (over: Partial<LostTurn> = {}): LostTurn => ({
    conversationId: 'c1', space: 'chat', prompt: 'Go on', vendor: AIVendor.OPENAI, sentAt: SENT_AT,
    knownConversationIds: new Set(['old']), shownMessageIds: new Set(['r1']), ...over,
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
        chats.mockResolvedValue(chat('c1', [block('Hi', reply('r1', 'Hello')), block('Go on', reply('r2'))], [{ messageId: 'r2', runId: 'run-2' }]))
        expect(await look(turn())).toMatchObject({ conversationId: 'c1', reply: { messageId: 'r2' }, runId: 'run-2' })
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

    test('a reply made again has the id of the one it replaces: only another text is new', async () => {
        const replaced = { messageId: 'r1', text: 'Earlier' }
        chats.mockResolvedValue(chat('c1', [block('Go on', reply('r1', 'Earlier'))]))
        expect(await look(turn({ replaced }))).toBeNull()
        chats.mockResolvedValue(chat('c1', [block('Go on', reply('r1', 'Later'))]))
        expect(await look(turn({ replaced }))).toMatchObject({ reply: { text: 'Later' } })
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
        ])('not a chat when %s', async (_what, listed, blocks) => {
            list.mockResolvedValue({ conversations: [listed] })
            chats.mockResolvedValue(chat(listed.conversationId, blocks))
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
