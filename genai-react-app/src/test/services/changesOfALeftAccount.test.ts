import { resumeRun } from '../../services/resumeRunService'
import { saveAIConfigPreferences } from '../../services/saveAIConfigService'
import { storeEmbeddingKey, EmbeddingVendor } from '../../services/embeddingKeysService'
import { sealForAccount } from '../../services/keySealing'
import { sharePart } from '../../services/partService'
import { clearHostRefusal, getHostRefusal, subscribeHostRefusal } from '../../stores/hostRefusalStore'
import { replaceAiPreferences } from '../../stores/aiPreferencesStore'
import { leavePage, setPageAccount } from '../../utils/accountFetch'
import { fetchWithRetry } from '../../utils/apiUtils'
import { changeEach, isReplaced } from '../../utils/changeOrder'
import { hostToken } from '../../utils/macBridge'

jest.mock('../../services/keySealing', () => ({
    forgetSealingKey: () => {},
    sealForAccount: jest.fn(),
    sealingKey: async () => ({ local: true }),
}))

const A = hostToken('cust-a')
const B = hostToken('cust-b')

describe('the changes of an account that left the page (UA-851, UA-852)', () => {
    const originalFetch = global.fetch
    const told: string[] = []
    let stopListening = () => {}

    const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve() }
    const pass = async (ms: number) => {
        await flush()
        jest.advanceTimersByTime(ms)
        await flush()
    }
    /** Longer than every wait of a call together. */
    const EVERY_WAIT_MS = 8000
    /** What the calls get, in turn; after that, each one is done. The token of each call so far. */
    const serve = (...answers: (number | 'lost' | (() => Response))[]) => {
        const tokens: string[] = []
        global.fetch = jest.fn(async (_url: string, init: any) => {
            tokens.push(init.headers.Authorization.replace('Bearer ', ''))
            const answer = answers.shift() ?? 200
            if (answer === 'lost') throw new TypeError('Failed to fetch')
            return typeof answer === 'number' ? new Response('{}', { status: answer }) : answer()
        }) as any
        return tokens
    }

    beforeEach(() => {
        jest.useFakeTimers()
        jest.spyOn(console, 'warn').mockImplementation(() => {})
        jest.spyOn(console, 'error').mockImplementation(() => {})
        replaceAiPreferences('cust-a', {})
        clearHostRefusal()
        told.length = 0
        stopListening = subscribeHostRefusal(() => { told.push(getHostRefusal()?.code ?? '') })
        setPageAccount(A)
    })
    afterEach(() => {
        stopListening()
        setPageAccount(undefined)
        jest.useRealTimers()
        global.fetch = originalFetch
        jest.restoreAllMocks()
    })

    test.each<[string, number | 'lost' | (() => Response), string]>([
        ['refused', 400, 'LEFT_CHANGE_NOT_DONE'],
        ['failed by the server', 500, 'LEFT_CHANGE_UNKNOWN'],
        ['lost', 'lost', 'LEFT_CHANGE_UNKNOWN'],
        ['refused for its account', () => new Response('{"code":"ACCOUNT_CHANGED"}', { status: 409 }), 'ACCOUNT_CHANGED'],
    ])("the answer to a paused run that is %s after the switch is told, though the run's card is gone", async (_what, answer, words) => {
        const tokens = serve(answer)
        const sent = resumeRun(A, 'r1', 'c1', { reply: 'yes' })
        setPageAccount(B)
        await pass(EVERY_WAIT_MS)
        await sent
        expect(tokens).toEqual([A])
        expect(told).toEqual([words])
    })

    test('a waiting change is not sent when its account is back on the page either, and it hears so', async () => {
        const tokens = serve(() => new Response('{"code":"RATE_LIMITED"}', { status: 429 }))
        const settled = sharePart(A, 'P1', 'CU-2').catch(error => error)
        await pass(10)
        setPageAccount(B)
        setPageAccount(A)
        await pass(EVERY_WAIT_MS)
        expect(await settled).toMatchObject({ name: 'AbortError' })
        expect(tokens).toEqual([A])
        expect(told).toEqual(['LEFT_CHANGE_NOT_DONE'])
    })

    test('one that the page before still starts after the switch goes out once, for the host to refuse, and never again', async () => {
        const tokens = serve(500)
        setPageAccount(B)
        const settled = sharePart(A, 'P1', 'CU-2').catch(error => error)
        await pass(EVERY_WAIT_MS)
        expect(await settled).toMatchObject({ name: 'AbortError' })
        expect(tokens).toEqual([A])
        expect(told).toEqual(['LEFT_CHANGE_UNKNOWN'])
    })

    test("the same setting of the next account doesn't replace it: what became of it is still told", async () => {
        const prefer = (token: string, contextSummarizeAtPercent: number) => saveAIConfigPreferences(token, { aiConfigPreferences: { contextSummarizeAtPercent } })
        const tokens = serve(500, 500)
        const older = prefer(A, 60).catch(error => error)
        await pass(10)
        setPageAccount(B)
        const newer = prefer(B, 80)
        await pass(EVERY_WAIT_MS)
        expect(isReplaced(await older)).toBe(false)
        await newer
        expect(tokens).toEqual([A, B, B])
        expect(told).toEqual(['LEFT_CHANGE_UNKNOWN'])
    })

    test('one that its own newer change replaced before the switch is told by nobody', async () => {
        const tokens = serve(500)
        const older = sharePart(A, 'P1', 'CU-2', 'EDIT').catch(error => error)
        await pass(10)
        await sharePart(A, 'P1', 'CU-2', 'VIEW')
        setPageAccount(B)
        await pass(EVERY_WAIT_MS)
        expect(isReplaced(await older)).toBe(true)
        expect(tokens).toEqual([A, A])
        expect(told).toEqual([])
    })

    test('a key still being sealed at the switch is not sent at all', async () => {
        const tokens = serve()
        let sealed = (_value: null) => {}
        ;(sealForAccount as jest.Mock).mockReturnValueOnce(new Promise(resolve => { sealed = resolve }))
        const settled = storeEmbeddingKey(A, EmbeddingVendor.VOYAGE, 'k').catch(error => error)
        await pass(10)
        setPageAccount(B)
        sealed(null)
        expect(await settled).toMatchObject({ name: 'AbortError' })
        expect(tokens).toEqual([])
        expect(told).toEqual(['LEFT_CHANGE_NOT_DONE'])
    })

    test("what the server holds isn't asked for an account that has left", async () => {
        const readBack = jest.fn(async () => ({ id: 1 }))
        for (const answer of ['lost', () => new Response('{"code":"ENGINE_STOPPED"}', { status: 502 })] as const) {
            serve(answer)
            const made = fetchWithRetry('/x', { method: 'POST', headers: { Authorization: `Bearer ${A}` }, readBack })
            setPageAccount(B)
            await pass(EVERY_WAIT_MS)
            expect((await made).ok).toBe(false)
            setPageAccount(A)
        }
        expect(readBack).not.toHaveBeenCalled()
        expect(told).toEqual(['LEFT_CHANGE_UNKNOWN', 'LEFT_CHANGE_UNKNOWN'])
    })

    test('a read that waits ends without a word, and so does a change that was stopped', async () => {
        const tokens = serve(500, 500)
        const stop = new AbortController()
        const calls = [
            fetchWithRetry('/x', { headers: { Authorization: `Bearer ${A}` } }),
            fetchWithRetry('/x', { method: 'POST', safeToRepeat: 'setting', signal: stop.signal, headers: { Authorization: `Bearer ${A}` } }),
        ].map(call => call.catch(error => error.name))
        await pass(10)
        stop.abort()
        setPageAccount(B)
        await pass(EVERY_WAIT_MS)
        expect(await Promise.all(calls)).toEqual(['AbortError', 'AbortError'])
        expect(tokens).toEqual([A, A])
        expect(told).toEqual([])
    })

    test('in a browser, one that waits is dropped at a sign-out and told of; an answer that still comes is for the page to tell', async () => {
        setPageAccount(undefined)
        const headers = { Authorization: 'Bearer jwt' }
        for (const [answer, ended, words] of [[429, 'AbortError', ['LEFT_CHANGE_NOT_DONE']], [500, 'AbortError', ['LEFT_CHANGE_UNKNOWN']], [400, 400, []]] as const) {
            told.length = 0
            const tokens = serve(answer)
            const settled = fetchWithRetry('/x', { method: 'POST', safeToRepeat: 'setting', headers }).then(response => response.status, error => error.name)
            leavePage()
            await pass(EVERY_WAIT_MS)
            expect(await settled).toBe(ended)
            expect(tokens).toEqual(['jwt'])
            expect(told).toEqual(words)
        }
        told.length = 0
        serve(500, 500)
        const silent = [fetchWithRetry('/x', { headers }), fetchWithRetry('/x', { method: 'POST', safeToRepeat: 'setting', background: true, headers })]
            .map(call => call.catch(error => error.name))
        await pass(10)
        leavePage()
        await pass(EVERY_WAIT_MS)
        expect(await Promise.all(silent)).toEqual(['AbortError', 'AbortError'])
        expect(told).toEqual([])
    })

    test('the rest of several changes is not made, and is told of once, in the Mac app and in a browser', async () => {
        for (const [account, leave] of [[A, () => setPageAccount(B)], [undefined, leavePage]] as const) {
            setPageAccount(account)
            told.length = 0
            const made: string[] = []
            const step = (thing: string, act = () => {}) => ({ thing, make: async () => { made.push(thing); act() } })
            await expect(changeEach([step('a'), step('b', leave), step('c'), step('d')])).rejects.toMatchObject({ name: 'AbortError' })
            expect(made).toEqual(['a', 'b'])
            expect(told).toEqual(['LEFT_CHANGE_NOT_DONE'])
        }
    })
})
