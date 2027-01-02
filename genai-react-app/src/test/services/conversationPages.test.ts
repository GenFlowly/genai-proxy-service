import { getConversation, getConversationOutline } from '../../services/conversationService'
import { fetchWithRetry } from '../../utils/apiUtils'

jest.mock('../../utils/apiUtils')
const mockFetch = fetchWithRetry as jest.Mock

const turn = (n: number, overrides: Record<string, unknown> = {}) => ({
    prompt: { instructionId: '', instructionVersion: '', prompt: 'Go on' },
    promptMessageId: `p-${n}`,
    responses: [{ text: `Answer ${n}`, aiVendor: 'OPENAI', messageId: `r-${n}` }],
    ...overrides,
})
const older = (overrides: Record<string, unknown> = {}) => ({
    cursor: 'a+b/c=',
    turns: 550,
    usage: [{ aiVendor: 'CLAUDE', inputTokens: 100, outputTokens: 10, totalTokens: 110, tokensReadFromCache: 0, costUsd: 0.5 }],
    ...overrides,
})
const answer = (body: unknown) => mockFetch.mockResolvedValue({ ok: true, json: async () => body })
const askedFor = () => new URL(mockFetch.mock.calls[0][0], 'http://localhost')

describe('reading a chat in parts', () => {
    test('the newest page is asked for with its size and no cursor', async () => {
        answer({ promptAndResponseList: [turn(1)] })
        await getConversation('tok', 'c 1')
        expect(askedFor().pathname).toBe('/api/v1/chat')
        expect(Object.fromEntries(askedFor().searchParams)).toEqual({ conversationId: 'c 1', limit: '50' })
    })

    test('the page before is asked for by the cursor, as it came', async () => {
        answer({ promptAndResponseList: [turn(1)] })
        await getConversation('tok', 'c1', 'a+b/c=')
        expect(Object.fromEntries(askedFor().searchParams)).toEqual({ conversationId: 'c1', limit: '50', cursor: 'a+b/c=' })
    })

    test('a page says what lies before it; the whole chat has nothing before it', async () => {
        answer({ promptAndResponseList: [turn(551)], older: older() })
        expect((await getConversation('tok', 'c1'))?.older).toEqual({ cursor: 'a+b/c=', turns: 550, usage: older().usage })

        answer({ promptAndResponseList: [turn(551)], older: older({ usage: null }) })
        expect((await getConversation('tok', 'c1'))?.older?.usage).toEqual([])

        answer({ promptAndResponseList: [turn(1)] })
        expect((await getConversation('tok', 'c1'))?.older).toBeNull()
    })

    test('a turn has the same id on every page, also one without a reply', async () => {
        const silent = turn(7, { responses: [] })
        answer({ promptAndResponseList: [turn(6), silent] })
        const first = await getConversation('tok', 'c1')
        answer({ promptAndResponseList: [turn(4), turn(5), silent] })
        const second = await getConversation('tok', 'c1')

        expect(first?.blocks.map(b => b.promptMessageId)).toEqual(['p-6', 'p-7'])
        expect(first?.blocks[1].conversationBlockId).toBe(second?.blocks[2].conversationBlockId)
        expect(second?.blocks[0].conversationBlockId).not.toBe(first?.blocks[0].conversationBlockId)
    })

    test("the chat's instruction is the loaded turns' latest, else the one from before them", async () => {
        const before = older({ instruction: { instructionId: 'I-old', instructionVersion: '3' } })
        answer({ promptAndResponseList: [turn(1)], older: before })
        expect((await getConversation('tok', 'c1'))?.instructionId).toBe('I-old')

        const withInstruction = turn(2, { prompt: { instructionId: 'I-new', instructionVersion: '1', prompt: 'x' } })
        answer({ promptAndResponseList: [withInstruction, turn(3)], older: before })
        expect((await getConversation('tok', 'c1'))?.instructionId).toBe('I-new')

        answer({ promptAndResponseList: [turn(1)], older: older({ instruction: null }) })
        expect((await getConversation('tok', 'c1'))?.instructionId).toBeNull()
    })

    test('the outline is every turn as one line; a server without one answers with the chat', async () => {
        const turns = [{ promptMessageId: 'p-1', responseMessageIds: ['r-1'], preview: 'Go on' }]
        answer({ turns })
        expect(await getConversationOutline('tok', 'c1')).toEqual(turns)
        expect(Object.fromEntries(askedFor().searchParams)).toEqual({ conversationId: 'c1', view: 'outline', limit: '200' })

        answer({ promptAndResponseList: [turn(1)] })
        expect(await getConversationOutline('tok', 'c1')).toBeNull()
    })

    test('a long outline is asked for page by page and reads from the first turn on', async () => {
        const line = (n: number) => ({ promptMessageId: `p-${n}`, responseMessageIds: [`r-${n}`], preview: `Question ${n}` })
        const reply = (body: unknown) => ({ ok: true, json: async () => body })
        mockFetch.mockReset()
        mockFetch
            .mockResolvedValueOnce(reply({ turns: [line(3)], older: { cursor: 'a+b', turns: 2 } }))
            .mockResolvedValueOnce(reply({ turns: [line(1), line(2)] }))
        expect(await getConversationOutline('tok', 'c1')).toEqual([line(1), line(2), line(3)])
        expect(mockFetch.mock.calls.map(([url]) => new URL(url, 'http://localhost').searchParams.get('cursor'))).toEqual([null, 'a+b'])

        answer({ turns: [line(3)], older: { cursor: 'a+b', turns: 2 } })
        await expect(getConversationOutline('tok', 'c1')).rejects.toThrow('no older turns')
    })
})
