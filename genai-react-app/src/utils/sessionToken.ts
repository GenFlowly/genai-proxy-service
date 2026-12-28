/** The quiet retries of a token request, as long apart as a request's own (fetchWithRetry). */
const RETRY_DELAYS_MS = [1000, 2000, 4000]
/** A token request that hangs can take longer than all the pauses: none is tried again after this. */
const RETRY_WINDOW_MS = 15_000

/** What Auth0 answers when only a sign-in brings a token again. */
const ENDED_SESSION_ERRORS = ['login_required', 'consent_required', 'missing_refresh_token', 'invalid_grant']

/** The session is over; any other error of a token request can pass. */
export function hasSessionEnded(error: unknown): boolean {
    const { error: code, message } = (error ?? {}) as { error?: string; message?: string }
    return (!!code && ENDED_SESSION_ERRORS.includes(code)) || !!message?.includes('Login required')
}

export function sessionEndedError(): Error & { error: string } {
    return Object.assign(new Error('Login required'), { error: 'login_required' })
}

/** A token request that failed in passing, its retries included. The person is still signed in. */
export class TokenUnavailableError extends Error {
    constructor(readonly reason: unknown) {
        super('No access token could be had')
        this.name = 'TokenUnavailableError'
    }
}

/**
 * A signed-in person's token. It never answers without one, because a request without a token is a
 * guest's: a failure that can pass is tried again while `isWanted`, then thrown as
 * TokenUnavailableError; the end of the session is thrown at once.
 */
export async function getTokenWithRetry(getToken: () => Promise<string>, isWanted: () => boolean): Promise<string> {
    const startedAt = Date.now()
    for (let attempt = 0; ; attempt++) {
        try {
            return await getToken()
        } catch (error) {
            if (hasSessionEnded(error)) throw error
            const delay = RETRY_DELAYS_MS[attempt]
            if (delay === undefined || Date.now() - startedAt > RETRY_WINDOW_MS) throw new TokenUnavailableError(error)
            await new Promise(resolve => setTimeout(resolve, delay))
            if (!isWanted()) throw new TokenUnavailableError(error)
        }
    }
}
