import React from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { AuthProvider, useAuth } from '../../context/AuthContext'
import { ToastProvider } from '../../context/ToastContext'
import { TakenOverNotice } from '../../components/common/TakenOverNotice/TakenOverNotice'
import { TAKEN_OVER_KEY } from '../../utils/signOut'
import { mockOnboardResponse } from '../fixtures/customerProfile'

const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub }))}.s`
const person = (sub: string) => ({ sub, name: sub, email: `${sub}@example.com` })

// One tab's Auth0 SDK: a token it hands out changes the person it names, as auth0-react does.
const mockTab: any = {}
let mockListen: (() => void) | null = null
jest.mock('@auth0/auth0-react', () => {
    const { useReducer } = require('react')
    return {
        Auth0Provider: ({ children }: any) => children,
        useAuth0: () => {
            const [, again] = useReducer((n: number) => n + 1, 0)
            mockListen = again
            return mockTab
        },
    }
})
const mockOnboardCustomer = jest.fn()
jest.mock('../../services/onboardUserService', () => ({ onboardCustomer: (...args: any[]) => mockOnboardCustomer(...args) }))
const mockOpenPage = jest.fn()
jest.mock('../../utils/signOut', () => {
    const actual = jest.requireActual('../../utils/signOut')
    return { ...actual, leaveTakenOverTab: (url: string) => actual.leaveTakenOverTab(url, mockOpenPage) }
})

let auth: ReturnType<typeof useAuth>
const Probe = () => {
    auth = useAuth()
    return <div data-testid="page">{`${auth.customerId} ${auth.isAuthenticated} ${auth.isSwitchingAccount}`}</div>
}

/** Auth0 answers each token request with this person's token from now on, and names them. */
const answersAs = (sub: string, token = jwt(sub)) => {
    mockTab.getAccessTokenSilently.mockImplementation(async () => {
        if (mockTab.user?.sub !== sub) {
            mockTab.user = person(sub)
            mockListen?.()
        }
        return token
    })
}

describe('a browser tab whose session ended while somebody else signed in to the browser (UA-852)', () => {
    beforeEach(() => {
        localStorage.clear()
        sessionStorage.clear()
        mockOpenPage.mockReset()
        Object.assign(mockTab, {
            isAuthenticated: true, isLoading: false, user: person('auth0|a'),
            loginWithRedirect: jest.fn(), logout: jest.fn(async () => undefined), revokeRefreshToken: jest.fn(async () => undefined), getAccessTokenSilently: jest.fn(),
        })
        answersAs('auth0|a')
        mockOnboardCustomer.mockReset().mockImplementation(async (_user: unknown, token: string) => ({
            ...mockOnboardResponse, customerId: token === jwt('auth0|a') ? 'cust-a' : 'cust-b',
        }))
    })

    const pageOfA = async () => {
        render(<AuthProvider><Probe /></AuthProvider>)
        await waitFor(() => expect(screen.getByTestId('page')).toHaveTextContent('cust-a true false'))
    }
    const expectLeft = () => {
        expect(mockOpenPage.mock.calls).toEqual([[window.location.origin]])
        expect(screen.getByTestId('page')).toHaveTextContent(/^null false/)
        // The tokens are the next person's by now: neither they nor their session end here
        expect(mockTab.revokeRefreshToken).not.toHaveBeenCalled()
        expect(mockTab.logout).not.toHaveBeenCalled()
        // The device's storage is the tabs' that are still signed in
        expect(localStorage.getItem('customerId')).toBe('cust-a')
    }

    test("the next person's token is handed to nothing on the page, which is left, once, however many calls ask", async () => {
        await pageOfA()
        sessionStorage.setItem('cust-a_instructions', '["private"]')
        answersAs('auth0|b')
        const asked = await act(async () => Promise.all([1, 2, 3].map(() => auth.getAccessTokenSilently().catch(error => error))))
        for (const answer of asked) expect(answer).toMatchObject({ error: 'login_required' })
        expect(sessionStorage.getItem('cust-a_instructions')).toBeNull()
        expect(mockOnboardCustomer).toHaveBeenCalledTimes(1)
        expectLeft()

        mockTab.getAccessTokenSilently.mockClear()
        await expect(auth.getAccessTokenSilently()).rejects.toMatchObject({ error: 'login_required' })
        expect(mockTab.getAccessTokenSilently).not.toHaveBeenCalled()
    })

    test('it is left as soon as Auth0 names the next person, also with a token that says nothing', async () => {
        await pageOfA()
        answersAs('auth0|b', 'opaque')
        await act(async () => { await auth.getAccessTokenSilently().catch(() => undefined) })
        expect(mockOnboardCustomer).toHaveBeenCalledTimes(1)
        expectLeft()
    })

    test('nothing of the page is shown under the next person before it is left', async () => {
        const seen: string[] = []
        const Watch = () => {
            const { user, customerId, isAuthenticated, isSwitchingAccount } = useAuth()
            if (user?.sub === 'auth0|b') seen.push(`${customerId} ${isAuthenticated} ${isSwitchingAccount}`)
            return null
        }
        render(<AuthProvider><Probe /><Watch /></AuthProvider>)
        await waitFor(() => expect(screen.getByTestId('page')).toHaveTextContent('cust-a true false'))
        answersAs('auth0|b')
        await act(async () => { await auth.getAccessTokenSilently().catch(() => undefined) })
        expect(seen).not.toEqual([])
        expect(seen.filter(line => !line.endsWith('false true'))).toEqual([])
    })

    test('the page opened next is the next person\'s, leaves nobody again, and says what happened', async () => {
        sessionStorage.setItem(TAKEN_OVER_KEY, '1')
        mockTab.user = person('auth0|b')
        answersAs('auth0|b')
        render(<AuthProvider><ToastProvider><TakenOverNotice /><Probe /></ToastProvider></AuthProvider>)
        await waitFor(() => expect(screen.getByTestId('page')).toHaveTextContent('cust-b true false'))
        await act(async () => { await auth.getAccessTokenSilently() })
        expect(mockOpenPage).not.toHaveBeenCalled()
        expect(screen.getByRole('status')).toHaveTextContent('Someone else signed in to this browser')
        expect(sessionStorage.getItem(TAKEN_OVER_KEY)).toBeNull()
    })

    test('the same person with a new token stays, and a page nobody took says nothing', async () => {
        render(<AuthProvider><ToastProvider><TakenOverNotice /><Probe /></ToastProvider></AuthProvider>)
        await waitFor(() => expect(screen.getByTestId('page')).toHaveTextContent('cust-a true false'))
        const renewed = `h.${btoa(JSON.stringify({ sub: 'auth0|a', iat: 2 }))}.s`
        answersAs('auth0|a', renewed)
        mockTab.user = person('auth0|a')
        await expect(auth.getAccessTokenSilently()).resolves.toBe(renewed)
        expect(mockOpenPage).not.toHaveBeenCalled()
        expect(screen.queryByRole('status')).toBeNull()
    })
})
