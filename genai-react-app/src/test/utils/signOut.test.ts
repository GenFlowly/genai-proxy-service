import { Buffer } from 'buffer'
import { webcrypto } from 'crypto'
import { BroadcastChannel as NodeBroadcastChannel } from 'worker_threads'
import { Auth0Client } from '@auth0/auth0-spa-js'
import {
    endAuth0Session,
    leaveEndedSession,
    leaveTakenOverTab,
    openSignOutChannel,
    pendingSignOut,
    recordSignIn,
    SIGN_OUT_CHANNEL,
    SIGN_OUT_MESSAGE,
    SIGNED_IN_AT_KEY,
    SIGNED_OUT_AT_KEY,
    TAKEN_OVER_KEY,
    wasTakenOver,
} from '../../utils/signOut'

const nextTask = () => new Promise(resolve => setTimeout(resolve, 20))

/** A pageshow event; persisted is a page coming back from the back-forward cache. */
const pageShow = (persisted: boolean): Event => Object.assign(new Event('pageshow'), { persisted })

const setVisibility = (state: DocumentVisibilityState) =>
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })

describe('pendingSignOut', () => {
    beforeEach(() => localStorage.clear())

    test('is none until a tab records a sign-out', () => {
        expect(pendingSignOut(1_000, 0)).toBeNull()
    })

    test('is a sign-out no earlier than this tab\'s session began and later than the last one it acted on', () => {
        localStorage.setItem(SIGNED_OUT_AT_KEY, '2000')

        expect(pendingSignOut(1_000, 0)).toEqual({ at: 2_000, signedInAgain: false })
        expect(pendingSignOut(2_000, 0)).toEqual({ at: 2_000, signedInAgain: false })
        // A session that began after it is not the one it ended
        expect(pendingSignOut(2_001, 0)).toBeNull()
        // Acted on already
        expect(pendingSignOut(1_000, 2_000)).toBeNull()
    })

    test('says when a session began after it, which Auth0\'s logout would end too', () => {
        localStorage.setItem(SIGNED_OUT_AT_KEY, '2000')
        recordSignIn(1_000)
        expect(pendingSignOut(1_000, 0)?.signedInAgain).toBe(false)

        recordSignIn(3_000)
        expect(pendingSignOut(1_000, 0)).toEqual({ at: 2_000, signedInAgain: true })
    })

    test('recordSignIn keeps the newest session\'s start', () => {
        recordSignIn(3_000)
        recordSignIn(1_000)
        expect(localStorage.getItem(SIGNED_IN_AT_KEY)).toBe('3000')
    })

    describe('a clock that was wrong', () => {
        const HOUR = 3_600_000

        test('a sign-out recorded later than now ends no session, not even once the clock has passed it', () => {
            const now = Date.now()
            const clock = jest.spyOn(Date, 'now').mockReturnValue(now)
            try {
                localStorage.setItem(SIGNED_OUT_AT_KEY, String(now + HOUR))
                expect(pendingSignOut(now - 1_000, 0)).toBeNull()
                expect(localStorage.getItem(SIGNED_OUT_AT_KEY)).toBeNull()
                clock.mockReturnValue(now + 2 * HOUR)
                expect(pendingSignOut(now - 1_000, 0)).toBeNull()
                expect(pendingSignOut(now + 1_000, 0)).toBeNull()
            } finally {
                clock.mockRestore()
            }
        })

        test('one another tab tells of happened while this one was open, whatever the clock said', () => {
            const now = Date.now()
            // The clock ran ahead at the sign-out, and at the start of this tab's session
            for (const [at, since] of [[now + HOUR, now - 1_000], [now - 1_000, now + HOUR]]) {
                localStorage.setItem(SIGNED_OUT_AT_KEY, String(at))
                expect(pendingSignOut(since, 0, true)).toEqual({ at, signedInAgain: false })
                expect(pendingSignOut(since, at, true)).toBeNull()
            }
        })

        test('a session that began by the same wrong clock is ended by a sign-out after it', () => {
            const now = Date.now()
            localStorage.setItem(SIGNED_OUT_AT_KEY, String(now + 2 * HOUR))
            expect(pendingSignOut(now + HOUR, 0)).toEqual({ at: now + 2 * HOUR, signedInAgain: false })
        })

        test('a sign-in recorded later than now gives way to the next one', () => {
            const now = Date.now()
            localStorage.setItem(SIGNED_IN_AT_KEY, String(now + HOUR))
            recordSignIn(now - 1_000)
            expect(localStorage.getItem(SIGNED_IN_AT_KEY)).toBe(String(now - 1_000))
        })
    })

    test('a time that is not one counts as none', () => {
        localStorage.setItem(SIGNED_OUT_AT_KEY, 'yesterday')
        expect(pendingSignOut(0, 0)).toBeNull()
        localStorage.setItem(SIGNED_OUT_AT_KEY, '2000')
        localStorage.setItem(SIGNED_IN_AT_KEY, '-5')
        expect(pendingSignOut(0, 0)).toEqual({ at: 2_000, signedInAgain: false })
    })

    test('no storage reads as no sign-out, and recording one never throws', () => {
        const getItem = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('refused') })
        const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('refused') })
        try {
            expect(pendingSignOut(0, 0)).toBeNull()
            expect(() => recordSignIn(1_000)).not.toThrow()
        } finally {
            getItem.mockRestore()
            setItem.mockRestore()
        }
    })
})

describe('openSignOutChannel', () => {
    const originalBroadcastChannel = (window as any).BroadcastChannel

    afterEach(() => {
        ;(window as any).BroadcastChannel = originalBroadcastChannel
        localStorage.clear()
    })

    describe('with BroadcastChannel', () => {
        beforeEach(() => {
            ;(window as any).BroadcastChannel = NodeBroadcastChannel
        })

        test('tells the other tabs, never itself, with a message that names no account', async () => {
            const heardHere = jest.fn()
            const heardThere = jest.fn()
            const here = openSignOutChannel(heardHere)
            const there = openSignOutChannel(heardThere)
            const listener = new NodeBroadcastChannel(SIGN_OUT_CHANNEL)
            const messages: unknown[] = []
            listener.onmessage = (event: any) => messages.push(event.data)
            try {
                here.announce()
                await nextTask()

                expect(heardHere).not.toHaveBeenCalled()
                expect(heardThere.mock.calls).toEqual([[true]])
                expect(messages).toEqual([SIGN_OUT_MESSAGE])
                expect(SIGN_OUT_MESSAGE).toEqual({ type: 'signed-out' })
                // What stays on the device is when, never who
                expect(Object.keys(localStorage)).toEqual([SIGNED_OUT_AT_KEY])
                expect(localStorage.getItem(SIGNED_OUT_AT_KEY)).toMatch(/^\d+$/)
            } finally {
                here.close()
                there.close()
                listener.close()
            }
        })

        test('a message that comes before the time it is about waits for that, and acts on no older one', async () => {
            localStorage.setItem(SIGNED_OUT_AT_KEY, '1766000000000')
            const heard = jest.fn()
            const channel = openSignOutChannel(heard)
            const other = new NodeBroadcastChannel(SIGN_OUT_CHANNEL)
            try {
                other.postMessage(SIGN_OUT_MESSAGE)
                await nextTask()
                expect(heard).not.toHaveBeenCalled()

                localStorage.setItem(SIGNED_OUT_AT_KEY, '1767000000000')
                window.dispatchEvent(new StorageEvent('storage', { key: SIGNED_OUT_AT_KEY, newValue: '1767000000000' }))
                expect(heard.mock.calls).toEqual([[true]])
            } finally {
                channel.close()
                other.close()
            }
        })

        test('ignores any other message on the channel, and hears nothing once closed', async () => {
            const heard = jest.fn()
            const channel = openSignOutChannel(heard)
            const other = new NodeBroadcastChannel(SIGN_OUT_CHANNEL)
            try {
                other.postMessage('signed-out')
                other.postMessage({ type: 'something-else' })
                other.postMessage(null)
                await nextTask()
                expect(heard).not.toHaveBeenCalled()

                channel.close()
                other.postMessage(SIGN_OUT_MESSAGE)
                window.dispatchEvent(new StorageEvent('storage', { key: SIGNED_OUT_AT_KEY, newValue: '1' }))
                window.dispatchEvent(pageShow(true))
                document.dispatchEvent(new Event('visibilitychange'))
                await nextTask()
                expect(heard).not.toHaveBeenCalled()
            } finally {
                other.close()
            }
        })

        test('still records the sign-out, which the storage event carries, when the channel refuses the message', () => {
            ;(window as any).BroadcastChannel = class extends NodeBroadcastChannel {
                postMessage(): void {
                    throw new Error('closed')
                }
            }
            const setItem = jest.spyOn(Storage.prototype, 'setItem')
            const channel = openSignOutChannel(jest.fn())
            try {
                expect(() => channel.announce()).not.toThrow()
                expect(setItem).toHaveBeenCalledWith(SIGNED_OUT_AT_KEY, expect.stringMatching(/^\d+$/))
            } finally {
                channel.close()
                setItem.mockRestore()
            }
        })
    })

    describe('without BroadcastChannel', () => {
        beforeEach(() => {
            ;(window as any).BroadcastChannel = undefined
        })

        test('announces by recording when it signed out, and nothing else', () => {
            const setItem = jest.spyOn(Storage.prototype, 'setItem')
            const channel = openSignOutChannel(jest.fn())
            try {
                channel.announce()
                expect(setItem).toHaveBeenCalledTimes(1)
                expect(setItem).toHaveBeenCalledWith(SIGNED_OUT_AT_KEY, expect.stringMatching(/^\d+$/))
                expect(Object.keys(localStorage)).toEqual([SIGNED_OUT_AT_KEY])
            } finally {
                channel.close()
                setItem.mockRestore()
            }
        })

        test('hears the key being set in another tab, not its removal nor any other key', () => {
            const heard = jest.fn()
            const channel = openSignOutChannel(heard)
            try {
                window.dispatchEvent(new StorageEvent('storage', { key: SIGNED_OUT_AT_KEY, newValue: null }))
                window.dispatchEvent(new StorageEvent('storage', { key: null, newValue: null }))
                window.dispatchEvent(new StorageEvent('storage', { key: 'theme', newValue: 'dark' }))
                expect(heard).not.toHaveBeenCalled()

                window.dispatchEvent(new StorageEvent('storage', { key: SIGNED_OUT_AT_KEY, newValue: '1766000000000' }))
                expect(heard.mock.calls).toEqual([[true]])
            } finally {
                channel.close()
            }
        })

        test('the time it knows already, put back by a tab that cleared the storage, is no sign-out; a new one is', () => {
            localStorage.setItem(SIGNED_OUT_AT_KEY, '1766000000000')
            const heard = jest.fn()
            const channel = openSignOutChannel(heard)
            const written = (newValue: string) => window.dispatchEvent(new StorageEvent('storage', { key: SIGNED_OUT_AT_KEY, newValue }))
            try {
                written('1766000000000')
                written('not a time')
                expect(heard).not.toHaveBeenCalled()

                // Also an earlier one: the clock was put back
                written('1765000000000')
                written('1765000000000')
                expect(heard.mock.calls).toEqual([[true]])
                written('1767000000000')
                expect(heard.mock.calls).toEqual([[true], [true]])
            } finally {
                channel.close()
            }
        })

        test('looks again when the page comes back from the back-forward cache or into view, which a sleeping tab hears nothing of', () => {
            const heard = jest.fn()
            const channel = openSignOutChannel(heard)
            try {
                window.dispatchEvent(pageShow(false))
                setVisibility('hidden')
                document.dispatchEvent(new Event('visibilitychange'))
                expect(heard).not.toHaveBeenCalled()

                window.dispatchEvent(pageShow(true))
                expect(heard.mock.calls).toEqual([[false]])
                setVisibility('visible')
                document.dispatchEvent(new Event('visibilitychange'))
                expect(heard.mock.calls).toEqual([[false], [false]])
            } finally {
                channel.close()
                setVisibility('visible')
            }
        })

        test('a browser that refuses a channel or storage still signs out', () => {
            ;(window as any).BroadcastChannel = class {
                constructor() {
                    throw new Error('blocked')
                }
            }
            const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
                throw new Error('storage refused')
            })
            try {
                const channel = openSignOutChannel(jest.fn())
                expect(() => channel.announce()).not.toThrow()
                channel.close()
            } finally {
                setItem.mockRestore()
            }
        })
    })
})

describe('leaveTakenOverTab', () => {
    beforeEach(() => sessionStorage.clear())

    test('takes what the tab holds away with the page, what is written while it leaves too, and says why on the next one, once', () => {
        const opened: string[] = []
        sessionStorage.setItem('cust-a_instructions', '["private"]')
        leaveTakenOverTab('https://app.example.test', url => { opened.push(url) })
        sessionStorage.setItem('cust-a_memories', '["late"]')
        expect(opened).toEqual(['https://app.example.test'])

        window.dispatchEvent(new Event('pagehide'))
        expect({ ...sessionStorage }).toEqual({ [TAKEN_OVER_KEY]: '1' })
        expect(wasTakenOver()).toBe(true)
        expect(wasTakenOver()).toBe(false)
        expect({ ...sessionStorage }).toEqual({})
    })

    test('a browser that refuses storage leaves the page all the same', () => {
        const refused = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('refused') })
        const clear = jest.spyOn(Storage.prototype, 'clear').mockImplementation(() => { throw new Error('refused') })
        const opened: string[] = []
        try {
            leaveTakenOverTab('https://app.example.test', url => { opened.push(url) })
            expect(() => window.dispatchEvent(new Event('pagehide'))).not.toThrow()
            expect(opened).toHaveLength(1)
            expect(wasTakenOver()).toBe(false)
        } finally {
            refused.mockRestore()
            clear.mockRestore()
        }
    })
})

const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString('base64url')
const jwt = (claims: object) => `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}.c2lnbmF0dXJl`

// Synthetic tokens and a made-up tenant: nothing here was issued by Auth0.
const DOMAIN = 'auth.example.test'
const CLIENT_ID = 'the-spa-client'
const ACCESS_TOKEN = jwt({ sub: 'auth0|someone', scope: 'openid profile email offline_access' })
const REFRESH_TOKEN = 'synthetic-refresh-token-0123456789'
const HINT_COOKIE = `auth0.${CLIENT_ID}.is.authenticated`

/** The SDK client as the website builds it: tokens in memory, refresh tokens with the hidden-frame fallback. */
const websiteClient = () => new Auth0Client({
    domain: DOMAIN,
    clientId: CLIENT_ID,
    cacheLocation: 'memory',
    useRefreshTokens: true,
    useRefreshTokensFallback: true,
    authorizationParams: {
        audience: 'https://api.example.test',
        redirect_uri: window.location.origin,
        scope: 'openid profile email offline_access',
    },
})

interface Call {
    url: string
    body: string
}

/** A sign-in through the SDK: the redirect, then the tenant's answer to the code exchange. Every later call is recorded. */
async function signIn(revokeAnswer: () => Promise<any>): Promise<{ client: Auth0Client; calls: Call[] }> {
    const client = websiteClient()
    await client.loginWithRedirect({ openUrl: async () => {} })
    const transaction = JSON.parse(sessionStorage.getItem(`a0.spajs.txs.${CLIENT_ID}`) ?? '{}')
    const now = Math.floor(Date.now() / 1000)
    const idToken = jwt({
        iss: `https://${DOMAIN}/`,
        aud: CLIENT_ID,
        sub: 'auth0|someone',
        nonce: transaction.nonce,
        iat: now,
        exp: now + 3600,
    })
    const calls: Call[] = []
    window.fetch = jest.fn(async (url: string, init: any) => {
        calls.push({ url, body: String(init?.body ?? '') })
        if (url.endsWith('/oauth/revoke')) return revokeAnswer()
        return {
            ok: true,
            status: 200,
            headers: new Map(),
            json: async () => ({
                access_token: ACCESS_TOKEN,
                id_token: idToken,
                refresh_token: REFRESH_TOKEN,
                scope: transaction.scope,
                expires_in: 86400,
                token_type: 'Bearer',
            }),
        }
    }) as any
    await client.handleRedirectCallback(`${window.location.origin}/?code=the-code&state=${encodeURIComponent(transaction.state)}`)
    calls.length = 0
    return { client, calls }
}

const revoked = async () => ({ ok: true, status: 200, headers: new Map(), text: async () => '' })

describe('endAuth0Session, with the SDK the website runs', () => {
    const originalCrypto = window.crypto
    const originalFetch = window.fetch

    beforeAll(() => {
        Object.defineProperty(window, 'crypto', { configurable: true, value: webcrypto })
    })

    afterAll(() => {
        Object.defineProperty(window, 'crypto', { configurable: true, value: originalCrypto })
        window.fetch = originalFetch
    })

    beforeEach(() => {
        localStorage.clear()
        sessionStorage.clear()
        document.cookie = `${HINT_COOKIE}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`
    })

    test('revokes the refresh token while the SDK still holds it, then goes through Auth0\'s logout', async () => {
        const { client, calls } = await signIn(revoked)
        const opened: string[] = []
        expect(document.cookie).toContain(HINT_COOKIE)

        await endAuth0Session(client, { logoutParams: { returnTo: window.location.origin }, openUrl: async (url: string) => { opened.push(url) } })

        const revocations = calls.filter(call => call.url === `https://${DOMAIN}/oauth/revoke`)
        expect(revocations).toHaveLength(1)
        const sent = new URLSearchParams(revocations[0].body)
        expect(sent.get('client_id')).toBe(CLIENT_ID)
        expect(sent.get('token')).toBe(REFRESH_TOKEN)
        // A public client: no secret goes with it
        expect(revocations[0].body).not.toContain('client_secret')
        expect(opened).toHaveLength(1)
        const logoutUrl = new URL(opened[0])
        expect(`${logoutUrl.origin}${logoutUrl.pathname}`).toBe(`https://${DOMAIN}/v2/logout`)
        expect(logoutUrl.searchParams.get('client_id')).toBe(CLIENT_ID)
        expect(logoutUrl.searchParams.get('returnTo')).toBe(window.location.origin)
        await expect(client.getTokenSilently({ cacheMode: 'cache-only' })).resolves.toBeUndefined()
    })

    test('a tab opened afterwards does not sign in again', async () => {
        const { client, calls } = await signIn(revoked)

        await endAuth0Session(client, { logoutParams: { returnTo: window.location.origin }, openUrl: async () => {} })
        calls.length = 0
        const later = websiteClient()
        await later.checkSession()

        expect(document.cookie).not.toContain(HINT_COOKIE)
        await expect(later.isAuthenticated()).resolves.toBe(false)
        expect(calls).toEqual([])
    })

    test.each([
        ['refused', async () => ({ ok: false, status: 400, headers: new Map(), text: async () => '{"error":"unsupported_token_type"}' })],
        ['unreachable', async () => { throw new TypeError('Failed to fetch') }],
    ])('signs out when Auth0 has the revocation %s', async (_label, answer) => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
        try {
            const { client } = await signIn(answer)
            const opened: string[] = []

            await endAuth0Session(client, { logoutParams: { returnTo: window.location.origin }, openUrl: async (url: string) => { opened.push(url) } })
            await nextTask()

            expect(opened).toHaveLength(1)
            await expect(client.getTokenSilently({ cacheMode: 'cache-only' })).resolves.toBeUndefined()
        } finally {
            warn.mockRestore()
        }
    })

    test('leaving a session that ended elsewhere revokes the refresh token, then opens the page afresh, without Auth0\'s logout', async () => {
        const { client, calls } = await signIn(revoked)
        const opened: string[] = []

        await leaveEndedSession(client, 'https://app.example.test', (url: string) => { opened.push(url) })

        const revocations = calls.filter(call => call.url === `https://${DOMAIN}/oauth/revoke`)
        expect(revocations).toHaveLength(1)
        expect(new URLSearchParams(revocations[0].body).get('token')).toBe(REFRESH_TOKEN)
        expect(opened).toEqual(['https://app.example.test'])
        // The newer session's tabs keep the "signed in here" hint a reload signs in with
        expect(document.cookie).toContain(HINT_COOKIE)
    })

    test('leaving opens the page afresh when the revocation is refused', async () => {
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
        const opened: string[] = []
        try {
            await leaveEndedSession({ revokeRefreshToken: async () => { throw new Error('revoke_error') } }, 'https://app.example.test', (url: string) => { opened.push(url) })
            await leaveEndedSession({}, 'https://app.example.test', (url: string) => { opened.push(url) })
        } finally {
            warn.mockRestore()
        }
        expect(opened).toEqual(['https://app.example.test', 'https://app.example.test'])
    })

    test('signs out when the SDK has no revocation, or refuses it outright', async () => {
        const logout = jest.fn().mockResolvedValue(undefined)
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
        try {
            await endAuth0Session({ logout }, { logoutParams: { returnTo: 'https://app.example.test' } })
            await endAuth0Session({ logout, revokeRefreshToken: () => { throw new Error('no client') } }, { logoutParams: { returnTo: 'https://app.example.test' } })
        } finally {
            warn.mockRestore()
        }
        expect(logout).toHaveBeenCalledTimes(2)
        expect(logout).toHaveBeenCalledWith({ logoutParams: { returnTo: 'https://app.example.test' } })
    })
})
