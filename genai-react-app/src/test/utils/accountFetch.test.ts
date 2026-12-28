import { accountFetch, setPageAccount } from '../../utils/accountFetch'
import { fetchWithRetry } from '../../utils/apiUtils'
import { getHostRefusal, clearHostRefusal } from '../../stores/hostRefusalStore'
import { hostToken } from '../../utils/macBridge'

const A = hostToken('cust-a')
const B = hostToken('cust-b')
const as = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } })

/** An answer whose status and whose body come when the test says so. */
function answer(status: number, body: unknown) {
    let come: () => void = () => {}
    let read: () => void = () => {}
    const came = new Promise<void>(resolve => { come = resolve })
    const wasRead = new Promise<void>(resolve => { read = resolve })
    const text = JSON.stringify(body)
    const response = {
        ok: status < 400, status, headers: new Headers(),
        json: async () => { await wasRead; return body },
        text: async () => { await wasRead; return text },
        clone() { return this },
    }
    global.fetch = jest.fn(async () => { await came; return response }) as any
    return { come, read }
}

describe('accountFetch', () => {
    const originalFetch = global.fetch
    beforeEach(() => { setPageAccount(A); clearHostRefusal() })
    afterEach(() => { setPageAccount(undefined); global.fetch = originalFetch })

    test('an answer for the account on the page is handed over as it came', async () => {
        const { come, read } = answer(200, { id: 1 })
        const call = accountFetch('/x', as(A))
        come()
        read()
        expect(await (await call).json()).toEqual({ id: 1 })
        expect(global.fetch).toHaveBeenCalledWith('/x', as(A))
    })

    test('one that comes after another account took the page is dropped, as an aborted call is', async () => {
        const { come, read } = answer(200, { id: 1 })
        const call = accountFetch('/x', as(A))
        setPageAccount(B)
        come()
        read()
        await expect(call).rejects.toMatchObject({ name: 'AbortError' })
    })

    test.each(['json', 'text'] as const)('one whose body (%s) is read while the account changes is dropped too', async (name) => {
        const { come, read } = answer(200, { id: 1 })
        const call = accountFetch('/x', as(A))
        come()
        const response = await call
        const body = response[name]()
        setPageAccount(null)
        read()
        await expect(body).rejects.toMatchObject({ name: 'AbortError' })
    })

    test('a refusal passes: it says what became of the call', async () => {
        const { come, read } = answer(409, { code: 'ACCOUNT_CHANGED' })
        const call = fetchWithRetry('/x', { method: 'POST', ...as(A) })
        setPageAccount(B)
        come()
        read()
        expect((await call).status).toBe(409)
        expect(getHostRefusal()?.code).toBe('ACCOUNT_CHANGED')
    })

    test("a dropped answer isn't asked for again", async () => {
        const { come, read } = answer(200, { id: 1 })
        const call = fetchWithRetry('/x', as(A))
        setPageAccount(B)
        come()
        read()
        await expect(call).rejects.toMatchObject({ name: 'AbortError' })
        expect(global.fetch).toHaveBeenCalledTimes(1)
    })

    test.each<[string, RequestInit | undefined]>([['a token of the browser', as('header.payload.signature')], ['no token', undefined]])(
        'a call with %s is fetch, unchanged, whoever is on the page', async (_what, init) => {
            const { come, read } = answer(200, { id: 1 })
            const call = accountFetch('/x', init)
            setPageAccount(B)
            come()
            read()
            expect(await (await call).json()).toEqual({ id: 1 })
        })

    test('a page that has not asked who it is drops nothing', async () => {
        setPageAccount(undefined)
        const { come, read } = answer(200, { id: 1 })
        const call = accountFetch('/x', as(A))
        come()
        read()
        expect(await (await call).json()).toEqual({ id: 1 })
    })
})

test("a name that holds a left account's words is only a name until an account has left", () => {
    jest.isolateModules(() => {
        const { isOfLeftAccount, leavePage, leftThePage } = require('../../utils/accountFetch')
        const said = `"${leftThePage().message}" was deleted.`
        expect(isOfLeftAccount(said)).toBe(false)
        leavePage()
        expect(isOfLeftAccount(said)).toBe(true)
        expect(isOfLeftAccount('"Citations" was deleted.')).toBe(false)
    })
})
