import React from 'react'
import { render } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { Buffer } from 'buffer'
import { webcrypto } from 'crypto'
import { Auth0Client } from '@auth0/auth0-spa-js'
import App from '../App'

// What the app hands Auth0's provider, which builds its SDK client from exactly these props.
const mockProviderProps: Record<string, any>[] = []
jest.mock('@auth0/auth0-react', () => ({
    Auth0Provider: (props: any) => {
        mockProviderProps.push(props)
        return props.children
    },
    useAuth0: () => ({
        isAuthenticated: false,
        isLoading: false,
        user: undefined,
        loginWithRedirect: jest.fn(),
        logout: jest.fn(),
        getAccessTokenSilently: jest.fn(),
    }),
}))
jest.mock('../AppContent', () => () => null)

const encode = (part: object) => Buffer.from(JSON.stringify(part)).toString('base64url')
const jwt = (claims: object) => `${encode({ alg: 'RS256', typ: 'JWT' })}.${encode(claims)}.c2lnbmF0dXJl`

// Synthetic tokens: fake claims and a fake signature, never issued by Auth0.
const ACCESS_TOKEN = jwt({ sub: 'auth0|someone', scope: 'openid profile email offline_access' })
const REFRESH_TOKEN = 'synthetic-refresh-token-0123456789'

function providerProps(): Record<string, any> {
    mockProviderProps.length = 0
    render(<MemoryRouter><App /></MemoryRouter>)
    return mockProviderProps[mockProviderProps.length - 1]
}

/** A sign-in through the SDK as the provider builds it: the redirect, then Auth0's answer to the code exchange. */
async function signIn(props: Record<string, any>): Promise<{ client: Auth0Client; idToken: string }> {
    const { children, onRedirectCallback, ...options } = props
    const client = new Auth0Client(options as any)
    await client.loginWithRedirect({ openUrl: async () => {} })
    const transaction = JSON.parse(sessionStorage.getItem(`a0.spajs.txs.${options.clientId}`) ?? '{}')
    const now = Math.floor(Date.now() / 1000)
    const idToken = jwt({
        iss: `https://${options.domain}/`,
        aud: options.clientId,
        sub: 'auth0|someone',
        email: 'someone@example.com',
        nonce: transaction.nonce,
        iat: now,
        exp: now + 3600,
    })
    window.fetch = jest.fn(async () => ({
        ok: true,
        headers: new Map(),
        json: async () => ({
            access_token: ACCESS_TOKEN,
            id_token: idToken,
            refresh_token: REFRESH_TOKEN,
            scope: transaction.scope,
            expires_in: 86400,
            token_type: 'Bearer',
        }),
    })) as any
    await client.handleRedirectCallback(`${window.location.origin}/?code=the-code&state=${encodeURIComponent(transaction.state)}`)
    return { client, idToken }
}

const deviceStorage = (): string => JSON.stringify(Object.entries(localStorage))

describe('the Auth0 session on the website', () => {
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
    })

    test('keeps its tokens in memory, with refresh tokens and a silent sign-in on reload', () => {
        const props = providerProps()
        expect(props.cacheLocation).toBe('memory')
        expect(props.useRefreshTokens).toBe(true)
        expect(props.useRefreshTokensFallback).toBe(true)
        // The "signed in here" hint a reload needs lasts as long as the tenant's session, not the SDK's one day
        expect(props.sessionCheckExpiryDays).toBe(30)
    })

    test('no access, ID or refresh token reaches localStorage after a sign-in', async () => {
        const { client, idToken } = await signIn(providerProps())

        await expect(client.getTokenSilently()).resolves.toBe(ACCESS_TOKEN)
        const stored = deviceStorage()
        for (const token of [ACCESS_TOKEN, idToken, REFRESH_TOKEN]) expect(stored).not.toContain(token)
        expect(Object.keys(localStorage).filter(key => key.startsWith('@@auth0spajs@@'))).toEqual([])
    })

    test('the check above sees the tokens when the SDK is told to keep them on the device', async () => {
        // A control: the SDK storing tokens on the device must trip the check above.
        // nosemgrep: auth0-token-in-localstorage -- control case: proves the check sees tokens the SDK is told to store (UA-685)
        await signIn({ ...providerProps(), cacheLocation: 'localstorage' })

        expect(deviceStorage()).toContain(REFRESH_TOKEN)
    })
})

describe('REACT_APP_AUTH0_CACHE_LOCATION', () => {
    const original = process.env.REACT_APP_AUTH0_CACHE_LOCATION

    afterEach(() => {
        if (original === undefined) delete process.env.REACT_APP_AUTH0_CACHE_LOCATION
        else process.env.REACT_APP_AUTH0_CACHE_LOCATION = original
    })

    const cacheLocation = (value: string | undefined): string => {
        if (value === undefined) delete process.env.REACT_APP_AUTH0_CACHE_LOCATION
        else process.env.REACT_APP_AUTH0_CACHE_LOCATION = value
        let location = ''
        jest.isolateModules(() => {
            location = require('../config/env').config.auth0.cacheLocation
        })
        return location
    }

    test("is memory unless a build asks for 'localstorage'", () => {
        expect(cacheLocation(undefined)).toBe('memory')
        expect(cacheLocation('')).toBe('memory')
        expect(cacheLocation('cookies')).toBe('memory')
        expect(cacheLocation('localstorage')).toBe('localstorage')
    })
})

describe('REACT_APP_AUTH0_SESSION_CHECK_DAYS', () => {
    const original = process.env.REACT_APP_AUTH0_SESSION_CHECK_DAYS

    afterEach(() => {
        if (original === undefined) delete process.env.REACT_APP_AUTH0_SESSION_CHECK_DAYS
        else process.env.REACT_APP_AUTH0_SESSION_CHECK_DAYS = original
    })

    const days = (value: string | undefined): number => {
        if (value === undefined) delete process.env.REACT_APP_AUTH0_SESSION_CHECK_DAYS
        else process.env.REACT_APP_AUTH0_SESSION_CHECK_DAYS = value
        let result = 0
        jest.isolateModules(() => {
            result = require('../config/env').config.auth0.sessionCheckExpiryDays
        })
        return result
    }

    test('is 30 days unless a build names another whole number of days', () => {
        expect(days(undefined)).toBe(30)
        expect(days('90')).toBe(90)
        for (const value of ['', '0', '-3', '1.5', 'thirty']) expect(days(value)).toBe(30)
    })
})
