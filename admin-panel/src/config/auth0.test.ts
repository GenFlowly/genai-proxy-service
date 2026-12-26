import { beforeEach, describe, expect, test, vi } from 'vitest'
import { Auth0Client } from '@auth0/auth0-spa-js'
import { endAuth0Session } from './signOut'

const ORIGIN = 'http://localhost:4000'
const encode = (part: object) => btoa(JSON.stringify(part)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const jwt = (claims: object) => `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}.c2lnbmF0dXJl`

// Synthetic tokens: fake claims and a fake signature, never issued by Auth0.
const ACCESS_TOKEN = jwt({ sub: 'auth0|admin', scope: 'openid profile email' })
const REFRESH_TOKEN = 'synthetic-refresh-token-0123456789'

async function options(env: Record<string, string> = {}) {
    vi.resetModules()
    vi.unstubAllEnvs()
    vi.stubEnv('VITE_AUTH0_DOMAIN', 'auth.test.invalid')
    vi.stubEnv('VITE_AUTH0_CLIENT_ID', 'admin-client')
    vi.stubEnv('VITE_AUTH0_AUDIENCE', 'https://api.test.invalid')
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value)
    const { auth0ProviderOptions } = await import('./auth0')
    return auth0ProviderOptions(ORIGIN)
}

/** A sign-in through the SDK as the provider builds it: the redirect, then Auth0's answer to the code exchange. */
async function signIn(props: Awaited<ReturnType<typeof options>>) {
    const client = new Auth0Client(props)
    await client.loginWithRedirect({ openUrl: async () => {} })
    const transaction = JSON.parse(sessionStorage.getItem(`a0.spajs.txs.${props.clientId}`) ?? '{}')
    const now = Math.floor(Date.now() / 1000)
    const idToken = jwt({
        iss: `https://${props.domain}/`,
        aud: props.clientId,
        sub: 'auth0|admin',
        email: 'admin@example.com',
        nonce: transaction.nonce,
        iat: now,
        exp: now + 3600,
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
        access_token: ACCESS_TOKEN,
        id_token: idToken,
        refresh_token: REFRESH_TOKEN,
        scope: transaction.scope,
        expires_in: 86400,
        token_type: 'Bearer',
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })))
    await client.handleRedirectCallback(`${ORIGIN}/?code=the-code&state=${encodeURIComponent(transaction.state)}`)
    return { client, idToken }
}

const deviceStorage = (): string => JSON.stringify(Object.entries(localStorage))

describe("the admin panel's Auth0 session", () => {
    beforeEach(() => {
        localStorage.clear()
        sessionStorage.clear()
    })

    test('keeps its tokens in memory, and a reload signs in again through Auth0', async () => {
        const props = await options()
        expect(props.cacheLocation).toBe('memory')
        expect(props.useRefreshTokensFallback).toBe(true)
        expect(props.authorizationParams).toEqual({ redirect_uri: ORIGIN, audience: 'https://api.test.invalid' })
        // The "signed in here" hint a reload needs lasts as long as the tenant's session, not the SDK's one day
        expect(props.sessionCheckExpiryDays).toBe(30)
    })

    test('the session hint lasts the whole number of days a build names, else 30', async () => {
        expect((await options({ VITE_AUTH0_SESSION_CHECK_DAYS: '7' })).sessionCheckExpiryDays).toBe(7)
        for (const value of ['', '0', '-3', '1.5', 'thirty']) {
            expect((await options({ VITE_AUTH0_SESSION_CHECK_DAYS: value })).sessionCheckExpiryDays).toBe(30)
        }
    })

    test('no access, ID or refresh token reaches localStorage after a sign-in', async () => {
        const { client, idToken } = await signIn(await options({
            VITE_AUTH0_REFRESH_TOKENS: 'true',
            VITE_AUTH0_SCOPE: 'openid profile email offline_access',
        }))

        await expect(client.getTokenSilently()).resolves.toBe(ACCESS_TOKEN)
        const stored = deviceStorage()
        for (const token of [ACCESS_TOKEN, idToken, REFRESH_TOKEN]) expect(stored).not.toContain(token)
        expect(Object.keys(localStorage).filter(key => key.startsWith('@@auth0spajs@@'))).toEqual([])
    })

    test("the check above sees the tokens when a build asks for 'localstorage'", async () => {
        const props = await options({ VITE_AUTH0_CACHE_LOCATION: 'localstorage', VITE_AUTH0_REFRESH_TOKENS: 'true' })
        expect(props.cacheLocation).toBe('localstorage')
        await signIn(props)

        expect(deviceStorage()).toContain(REFRESH_TOKEN)
    })

    describe('signing out', () => {
        /** Signs out as the panel does, recording what reaches the tenant. */
        async function signOut(client: Auth0Client) {
            const calls: { url: string; body: string }[] = []
            vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
                calls.push({ url, body: String(init?.body ?? '') })
                return new Response('', { status: 200 })
            }))
            const opened: string[] = []
            await endAuth0Session(client, { logoutParams: { returnTo: ORIGIN }, openUrl: async (url: string) => { opened.push(url) } })
            return { calls, opened }
        }

        test('revokes the refresh token while the SDK still holds it, then goes through Auth0\'s logout', async () => {
            const { client } = await signIn(await options({
                VITE_AUTH0_REFRESH_TOKENS: 'true',
                VITE_AUTH0_SCOPE: 'openid profile email offline_access',
            }))

            const { calls, opened } = await signOut(client)

            const revocations = calls.filter(call => call.url === 'https://auth.test.invalid/oauth/revoke')
            expect(revocations).toHaveLength(1)
            const sent = new URLSearchParams(revocations[0].body)
            expect(sent.get('client_id')).toBe('admin-client')
            expect(sent.get('token')).toBe(REFRESH_TOKEN)
            expect(revocations[0].body).not.toContain('client_secret')
            expect(opened.map(url => new URL(url).pathname)).toEqual(['/v2/logout'])
            await expect(client.getTokenSilently({ cacheMode: 'cache-only' })).resolves.toBeUndefined()
        })

        test('without refresh tokens, the deployed default, it goes straight through Auth0\'s logout', async () => {
            const { client } = await signIn(await options())

            const { calls, opened } = await signOut(client)

            expect(calls).toEqual([])
            expect(opened.map(url => new URL(url).pathname)).toEqual(['/v2/logout'])
        })

        test('a refused revocation still signs out', async () => {
            const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
            const logout = vi.fn(async () => undefined)

            await endAuth0Session({ logout, revokeRefreshToken: async () => { throw new Error('revoke_error') } }, { logoutParams: { returnTo: ORIGIN } })
            await endAuth0Session({ logout, revokeRefreshToken: () => { throw new Error('no client') } }, { logoutParams: { returnTo: ORIGIN } })

            expect(logout).toHaveBeenCalledTimes(2)
            expect(logout).toHaveBeenCalledWith({ logoutParams: { returnTo: ORIGIN } })
            warn.mockRestore()
        })
    })
})
