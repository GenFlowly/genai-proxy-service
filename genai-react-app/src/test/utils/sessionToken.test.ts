import { getTokenWithRetry, hasSessionEnded, sessionEndedError, TokenUnavailableError } from '../../utils/sessionToken'

const failedInPassing = new Error('Failed to fetch')

/** Lets `ms` go by, second by second, with what each second sets off. */
async function pass(ms: number) {
    for (let gone = 0; gone <= ms; gone += 500) {
        if (gone > 0) jest.advanceTimersByTime(500)
        for (let i = 0; i < 5; i++) await Promise.resolve()
    }
}

describe('getTokenWithRetry', () => {
    beforeEach(() => jest.useFakeTimers())
    afterEach(() => jest.useRealTimers())

    test('answers with the token of a later try, 1, 2 and 4 seconds apart', async () => {
        const getToken = jest.fn().mockRejectedValueOnce(failedInPassing).mockRejectedValueOnce(failedInPassing)
            .mockRejectedValueOnce(failedInPassing).mockResolvedValueOnce('token')
        const token = getTokenWithRetry(getToken, () => true)
        const tries: number[] = []
        for (const ms of [500, 500, 1500, 500, 3500, 500]) {
            await pass(ms)
            tries.push(getToken.mock.calls.length)
        }
        expect(tries).toEqual([1, 2, 2, 3, 3, 4])
        await expect(token).resolves.toBe('token')
    })

    test('says that there is none after the last try, never an empty token', async () => {
        const getToken = jest.fn().mockRejectedValue(failedInPassing)
        const token = getTokenWithRetry(getToken, () => true).catch(error => error)
        await pass(10_000)
        const error = await token
        expect(error).toBeInstanceOf(TokenUnavailableError)
        expect(error.reason).toBe(failedInPassing)
        expect(hasSessionEnded(error)).toBe(false)
        expect(getToken).toHaveBeenCalledTimes(4)
    })

    test.each(['login_required', 'consent_required', 'missing_refresh_token', 'invalid_grant'])('%s ends the session: not tried again', async (code) => {
        const ended = Object.assign(new Error('x'), { error: code })
        const getToken = jest.fn().mockRejectedValue(ended)
        await expect(getTokenWithRetry(getToken, () => true)).rejects.toBe(ended)
        expect(getToken).toHaveBeenCalledTimes(1)
    })

    test('a session that ends between two tries stops them', async () => {
        const ended = sessionEndedError()
        const getToken = jest.fn().mockRejectedValueOnce(failedInPassing).mockRejectedValue(ended)
        const token = getTokenWithRetry(getToken, () => true).catch(error => error)
        await pass(10_000)
        await expect(token).resolves.toBe(ended)
        expect(getToken).toHaveBeenCalledTimes(2)
    })

    test('not tried again once nobody waits for it, nor when the first try hung', async () => {
        const getToken = jest.fn().mockRejectedValue(failedInPassing)
        const unwanted = getTokenWithRetry(getToken, () => false).catch(error => error)
        await pass(10_000)
        await expect(unwanted).resolves.toBeInstanceOf(TokenUnavailableError)
        expect(getToken).toHaveBeenCalledTimes(1)

        const hanging = jest.fn(() => new Promise<string>((_, reject) => { setTimeout(() => reject(failedInPassing), 20_000) }))
        const token = getTokenWithRetry(hanging, () => true).catch(error => error)
        await pass(30_000)
        await expect(token).resolves.toBeInstanceOf(TokenUnavailableError)
        expect(hanging).toHaveBeenCalledTimes(1)
    })
})

test('only what asks for a sign-in ends a session', () => {
    expect(hasSessionEnded(new Error('Login required'))).toBe(true)
    for (const error of [null, undefined, failedInPassing, Object.assign(new Error('Timeout'), { error: 'timeout' }), Object.assign(new Error('HTTP 403'), { status: 403 })]) {
        expect(hasSessionEnded(error)).toBe(false)
    }
})
