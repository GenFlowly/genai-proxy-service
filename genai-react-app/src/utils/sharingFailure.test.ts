import i18n from '../i18n'
import { SearchUserResponse } from '../models/user.models'
import { ModerationError } from '../services/moderationService'
import { OwnersOnlyError, SharingError, SharingFailure, saveSharing } from '../services/sharingService'
import { ServerMessageError, serverMessageText } from './serverMessage'
import { sharingFailureText } from './sharingFailure'

const refused = (code: string) => new ServerMessageError(serverMessageText({ code }), 403, code)
const person = (username: string): SearchUserResponse => ({ customerId: username === 'Public' ? 'PUBLIC' : `CU-${username}`, username })
const failure = (username: string, removed: boolean, error: unknown = new Error('network'), unsure = false): SharingFailure =>
    ({ user: person(username), removed, unsure, error })
const said = (...failures: SharingFailure[]) => sharingFailureText(i18n.t, new SharingError(failures))

describe("what a save of sharing says when it didn't change everybody's access (UA-862)", () => {
    test.each<[string, SharingFailure[], string]>([
        ['someone keeps access', [failure('ann', true)], 'Can still open it: @ann.'],
        ['several keep it, everyone too', [failure('ann', true), failure('Public', true)], 'Can still open it: @ann, everyone.'],
        ['someone gets none, and somebody else keeps it', [failure('ann', true), failure('bo', false)], 'Can still open it: @ann. Access not saved: @bo.'],
        ['the server said why, once for all it is for', [failure('ann', true, refused('CONVERSATION_UNSHARE_FORBIDDEN')), failure('bo', false, refused('CONVERSATION_SHARE_FORBIDDEN'))],
            "Can still open it: @ann. Access not saved: @bo. Only the chat's owner can do this."],
        ['two reasons', [failure('ann', true), failure('bo', false, new ModerationError("You can't share with this user.", 'BLOCKED')), failure('cy', false, refused('PART_SHARE_FORBIDDEN'))],
            "Can still open it: @ann. Access not saved: @bo. You can't share with this user. Access not saved: @cy. Only the part's creator and people it's shared with to edit can share it."],
        ['an answer was lost: the notice says what that means', [failure('ann', true, refused('ANSWER_LOST'), true), failure('bo', false, refused('ANSWER_LOST'), true)],
            'May still be able to open it: @ann. Access may not be saved: @bo.'],
        ["everyone's access, which only the owner takes away", [failure('Public', true, new OwnersOnlyError()), failure('ann', true)],
            'Can still open it: everyone. Only the owner can change that. Can still open it: @ann.'],
        ['a failure without words of the server', [failure('ann', true, new ServerMessageError('Unshare part failed', 500))], 'Can still open it: @ann.'],
        ['the part is gone', [failure('ann', true, refused('PART_NOT_FOUND')), failure('bo', false, refused('PART_NOT_FOUND'))],
            "This part doesn't exist any more, or you can't see it."],
    ])('%s', (_what, failures, text) => expect(said(...failures)).toBe(text))
})

describe('what a save of sharing did, and what it says', () => {
    type Answer = 'lost' | number | { status: number; code: string; params?: Record<string, string>; done?: boolean }
    const BLOCKED_WORDS = { status: 422, code: 'CONTENT_BLOCKED' }
    /** Who has access on the server. It makes each change but those it refuses with a code, whatever becomes of the answer. */
    const serve = (access: string[], answerTo: (method: string, customerId: string) => Answer) => {
        const has = new Set(access)
        global.fetch = jest.fn(async (url: string, { method, body }: RequestInit) => {
            const customerId = method === 'POST' ? JSON.parse(String(body)).targetCustomerId : new URL(url).searchParams.get('targetCustomerId')
            const answer = answerTo(method!, customerId)
            const refused = typeof answer === 'object' && !answer.done
            if (!refused && method === 'POST') has.add(customerId)
            if (!refused && method === 'DELETE') has.delete(customerId)
            if (answer === 'lost') throw new TypeError('Failed to fetch')
            return typeof answer === 'object' ? new Response(JSON.stringify(answer), { status: answer.status }) : new Response('{}', { status: answer })
        }) as unknown as typeof fetch
        return has
    }
    const save = async (kind: 'conversation' | 'instruction' | 'part', users: string[], removed: string[], isOwner = false) => {
        let text: string | null = null
        void saveSharing('tok', kind, 'I1', users.map(person), removed.map(person), isOwner).catch(error => { text = sharingFailureText(i18n.t, error) })
        for (let i = 0; i < 12; i++) {
            for (let j = 0; j < 30; j++) await Promise.resolve()
            jest.advanceTimersByTime(4000)
        }
        return text
    }
    beforeEach(() => {
        jest.useFakeTimers()
        jest.spyOn(console, 'warn').mockImplementation(() => {})
    })
    afterEach(() => {
        jest.useRealTimers()
        jest.restoreAllMocks()
    })

    test.each<[string, Answer]>([['no answer', 'lost'], ['a gateway\'s answer', 504], ['a 403 without a code', 403], ['an unexpected failure', { status: 500, code: 'INTERNAL_ERROR', done: true }]])(
        'access was given, but every try ended with %s: it may not be saved', async (_what, answer) => {
            const has = serve([], () => answer)
            expect(await save('conversation', ['ann'], [])).toBe('Access may not be saved: @ann.')
            expect(has).toContain('CU-ann')
        })

    test.each<[string, Answer, string]>([
        ['a refusal with its reason', BLOCKED_WORDS, "Access not saved: @ann. This can't be shared because it contains language that breaks our content rules."],
        ['a refusal by the owner\'s rule', { status: 403, code: 'CONVERSATION_SHARE_FORBIDDEN' }, "Access not saved: @ann. Only the chat's owner can do this."],
    ])('%s: access is not saved', async (_what, answer, text) => {
        const has = serve([], () => answer)
        expect(await save('conversation', ['ann'], [])).toBe(text)
        expect(has).not.toContain('CU-ann')
    })

    const LIMITED = { status: 429, code: 'RATE_LIMITED' }
    const NOT_OWNER = { status: 403, code: 'PART_SHARE_FORBIDDEN' }
    test.each<[string, Answer, Answer, string]>([
        ['no answer, then too many requests', 'lost', LIMITED, 'Access may not be saved: everyone. Too many requests. Try again shortly.'],
        ['no answer, then a refusal', 'lost', NOT_OWNER, "Access may not be saved: everyone. Only the part's creator and people it's shared with to edit can share it."],
        ["a gateway's answer, then a refusal", 504, NOT_OWNER, "Access may not be saved: everyone. Only the part's creator and people it's shared with to edit can share it."],
        ['an unexpected failure, then a refusal by the content rules', { status: 500, code: 'INTERNAL_ERROR', done: true }, BLOCKED_WORDS,
            "Access may not be saved: everyone. This can't be shared because it contains language that breaks our content rules."],
    ])('everyone was given access, and the tries ended with %s: it may not be saved', async (_what, first, later, text) => {
        const answers = [first]
        const has = serve([], () => answers.shift() ?? later)
        expect(await save('part', ['Public'], [], true)).toBe(text)
        expect(has).toContain('PUBLIC')
    })

    test('too many requests each time: no word about the access itself, so it may not be saved', async () => {
        serve([], () => LIMITED)
        expect(await save('part', ['ann'], [])).toBe('Access may not be saved: @ann. Too many requests. Try again shortly.')
    })

    test("everyone's access that the list didn't show and that can't be taken away: they may have it", async () => {
        const has = serve(['CU-ann'], (_method, customerId) => customerId === 'PUBLIC' ? LIMITED : 200)
        expect(await save('part', [], ['ann'], true)).toBe('May still be able to open it: everyone. Too many requests. Try again shortly.')
        expect(Array.from(has)).toEqual([])
    })

    test('from some people to everyone, and everyone is refused: they keep their access, and it says so', async () => {
        const has = serve(['CU-ann', 'CU-bo'], (_method, customerId) => customerId === 'PUBLIC' ? BLOCKED_WORDS : 200)
        expect(await save('conversation', ['Public'], ['ann', 'bo']))
            .toBe("Can still open it: @ann, @bo. Access not saved: everyone. This can't be shared because it contains language that breaks our content rules.")
        expect(Array.from(has)).toEqual(['CU-ann', 'CU-bo'])
    })

    test('the same when nobody knows whether everyone got it: that the others keep theirs is certain', async () => {
        const has = serve(['CU-ann'], () => 504)
        expect(await save('part', ['Public'], ['ann'])).toBe('Can still open it: @ann. Access may not be saved: everyone.')
        expect(has).toContain('CU-ann')
    })

    test('a part that is gone: no id, and nobody who can still open it', async () => {
        serve([], () => ({ status: 404, code: 'PART_NOT_FOUND', params: { name: 'PRT-0123' } }))
        expect(await save('part', ['bo'], ['ann'])).toBe("This part doesn't exist any more, or you can't see it.")
    })
})
