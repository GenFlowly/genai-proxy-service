import React from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import '@testing-library/jest-dom'
import { BroadcastChannel as NodeBroadcastChannel } from 'worker_threads'
import { AuthProvider, useAuth } from '../../context/AuthContext'
import { SIGN_OUT_STORAGE_KEY } from '../../utils/signOut'

// Each tab gets its own Auth0 SDK, as each browser tab does: a provider of the tab's useAuth0 answer.
jest.mock('@auth0/auth0-react', () => {
    const { createContext, useContext } = require('react')
    const MockTab = createContext(null)
    return {
        Auth0Provider: ({ children }: any) => children,
        useAuth0: () => useContext(MockTab),
        MockTab,
    }
})
const { MockTab } = jest.requireMock('@auth0/auth0-react')

const mockOnboardCustomer = jest.fn()
jest.mock('../../services/onboardUserService', () => ({
    onboardCustomer: (...args: any[]) => mockOnboardCustomer(...args),
}))
jest.mock('../../services/instructionService', () => ({
    getCustomerInstructions: jest.fn().mockResolvedValue({ instructions: [] }),
}))

type TabAuth0 = ReturnType<typeof tabAuth0>

function tabAuth0(token: string, { signedIn = true }: { signedIn?: boolean } = {}) {
    return {
        isAuthenticated: signedIn,
        isLoading: false,
        user: signedIn ? { sub: 'auth0|someone', email: 'someone@example.com', name: 'Someone' } : undefined,
        getAccessTokenSilently: jest.fn().mockResolvedValue(token),
        revokeRefreshToken: jest.fn().mockResolvedValue(undefined),
        logout: jest.fn().mockResolvedValue(undefined),
        loginWithRedirect: jest.fn().mockResolvedValue(undefined),
    }
}

const Probe = ({ tab }: { tab: string }) => {
    const auth = useAuth()
    const [tokenAnswer, setTokenAnswer] = React.useState('')
    return (
        <div>
            <div data-testid={`${tab}-auth`}>{auth.isAuthenticated ? 'SIGNED_IN' : 'SIGNED_OUT'}</div>
            <div data-testid={`${tab}-customer`}>{auth.customerId ?? 'none'}</div>
            <div data-testid={`${tab}-token`}>{tokenAnswer}</div>
            <button data-testid={`${tab}-logout`} onClick={() => auth.logout({ returnTo: window.location.origin })}>Log out</button>
            <button data-testid={`${tab}-sign-in`} onClick={() => { void auth.loginWithRedirect() }}>Sign in</button>
            <button
                data-testid={`${tab}-get-token`}
                onClick={() => auth.getAccessTokenSilently().then(setTokenAnswer, (error: any) => setTokenAnswer(error?.error ?? 'failed'))}
            >Token</button>
        </div>
    )
}

function renderTabs(a: TabAuth0, b: TabAuth0) {
    return render(
        <>
            <MockTab.Provider value={a}><AuthProvider><Probe tab="a" /></AuthProvider></MockTab.Provider>
            <MockTab.Provider value={b}><AuthProvider><Probe tab="b" /></AuthProvider></MockTab.Provider>
        </>
    )
}

const signedOutEverywhere = (auth0: TabAuth0) => {
    expect(auth0.logout).toHaveBeenCalledTimes(1)
    // Through Auth0's logout page, which ends the session a tab opened later would sign in from
    expect(auth0.logout).toHaveBeenCalledWith({ logoutParams: { returnTo: window.location.origin } })
    expect(auth0.revokeRefreshToken).toHaveBeenCalledTimes(1)
    // The refresh token is revoked while the SDK still holds it
    expect(auth0.revokeRefreshToken.mock.invocationCallOrder[0]).toBeLessThan(auth0.logout.mock.invocationCallOrder[0])
}

describe('a sign-out in one tab', () => {
    const originalBroadcastChannel = (window as any).BroadcastChannel
    const sent: unknown[] = []

    beforeEach(() => {
        jest.clearAllMocks()
        localStorage.clear()
        sessionStorage.clear()
        sent.length = 0
        mockOnboardCustomer.mockResolvedValue({ customerId: 'cust-1' })
        // Node's BroadcastChannel delivers to every other channel of the name, never to the sender, as a browser's does
        ;(window as any).BroadcastChannel = class extends NodeBroadcastChannel {
            postMessage(message: unknown) {
                sent.push(message)
                super.postMessage(message)
            }
        }
    })

    afterEach(() => {
        ;(window as any).BroadcastChannel = originalBroadcastChannel
    })

    test('signs out every other tab: it forgets the account, revokes its own refresh token and ends its Auth0 session', async () => {
        const a = tabAuth0('token-a')
        const b = tabAuth0('token-b')
        renderTabs(a, b)
        await waitFor(() => expect(screen.getByTestId('b-auth')).toHaveTextContent('SIGNED_IN'))
        await waitFor(() => expect(screen.getByTestId('a-auth')).toHaveTextContent('SIGNED_IN'))

        fireEvent.click(screen.getByTestId('a-logout'))
        // Tab B's own content cache: tab A's sign-out has already cleared its own
        sessionStorage.setItem('cust-1_memories_cache_v1', 'the account\'s memories')

        await waitFor(() => expect(b.logout).toHaveBeenCalled())
        signedOutEverywhere(a)
        signedOutEverywhere(b)
        expect(screen.getByTestId('b-auth')).toHaveTextContent('SIGNED_OUT')
        expect(screen.getByTestId('b-customer')).toHaveTextContent('none')
        expect(sessionStorage.getItem('cust-1_memories_cache_v1')).toBeNull()
        // The message names no account and carries no token
        expect(sent).toEqual([{ type: 'signed-out' }])
    })

    test('a tab mid-request when it hears of it neither comes back signed in nor loops', async () => {
        const a = tabAuth0('token-a')
        const b = tabAuth0('token-b')
        let answerTabB: (value: unknown) => void = () => {}
        mockOnboardCustomer.mockImplementation((_user: unknown, token: string) =>
            token === 'token-b' ? new Promise(resolve => { answerTabB = resolve }) : Promise.resolve({ customerId: 'cust-1' }))
        renderTabs(a, b)
        await waitFor(() => expect(screen.getByTestId('a-auth')).toHaveTextContent('SIGNED_IN'))
        await waitFor(() => expect(mockOnboardCustomer).toHaveBeenCalledWith(expect.anything(), 'token-b'))

        fireEvent.click(screen.getByTestId('a-logout'))
        await waitFor(() => expect(b.logout).toHaveBeenCalled())

        // Tab B's account arrives after it signed out, and it asks for a token and a sign-in again
        await act(async () => answerTabB({ customerId: 'cust-1' }))
        fireEvent.click(screen.getByTestId('b-get-token'))
        fireEvent.click(screen.getByTestId('b-sign-in'))

        await waitFor(() => expect(screen.getByTestId('b-token')).toHaveTextContent('login_required'))
        expect(screen.getByTestId('b-auth')).toHaveTextContent('SIGNED_OUT')
        expect(screen.getByTestId('b-customer')).toHaveTextContent('none')
        expect(b.getAccessTokenSilently).toHaveBeenCalledTimes(1)
        expect(b.loginWithRedirect).not.toHaveBeenCalled()
        signedOutEverywhere(b)
        expect(a.logout).toHaveBeenCalledTimes(1)
        expect(sent).toHaveLength(1)
    })

    test('a signed-out tab only forgets what it holds, and stays where it is', async () => {
        const a = tabAuth0('token-a')
        const b = tabAuth0('token-b', { signedIn: false })
        renderTabs(a, b)
        await waitFor(() => expect(screen.getByTestId('a-auth')).toHaveTextContent('SIGNED_IN'))

        fireEvent.click(screen.getByTestId('a-logout'))
        await waitFor(() => expect(a.logout).toHaveBeenCalled())
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })

        expect(b.logout).not.toHaveBeenCalled()
        expect(b.revokeRefreshToken).not.toHaveBeenCalled()
        fireEvent.click(screen.getByTestId('b-sign-in'))
        expect(b.loginWithRedirect).toHaveBeenCalled()
    })

    test('a session that ended on its own signs only its own tab out', async () => {
        const a = tabAuth0('token-a')
        const b = tabAuth0('token-b')
        renderTabs(a, b)
        await waitFor(() => expect(screen.getByTestId('a-auth')).toHaveTextContent('SIGNED_IN'))

        a.getAccessTokenSilently.mockRejectedValue({ error: 'login_required' })
        fireEvent.click(screen.getByTestId('a-get-token'))
        await waitFor(() => expect(a.logout).toHaveBeenCalledWith({ logoutParams: { returnTo: window.location.origin }, openUrl: false }))
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })

        expect(sent).toEqual([])
        expect(b.logout).not.toHaveBeenCalled()
        expect(screen.getByTestId('b-auth')).toHaveTextContent('SIGNED_IN')
    })

    test('without BroadcastChannel the other tabs hear of it through a storage event', async () => {
        ;(window as any).BroadcastChannel = undefined
        // The browser hands a localStorage write to every other tab of the origin as a storage event
        const setItem = Storage.prototype.setItem
        const written: [string, string][] = []
        const toOtherTabs = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
            setItem.call(this, key, value)
            written.push([key, value])
            if (key === SIGN_OUT_STORAGE_KEY) setTimeout(() => window.dispatchEvent(new StorageEvent('storage', { key, newValue: value })), 0)
        })
        try {
            const a = tabAuth0('token-a')
            const b = tabAuth0('token-b')
            renderTabs(a, b)
            await waitFor(() => expect(screen.getByTestId('b-auth')).toHaveTextContent('SIGNED_IN'))

            fireEvent.click(screen.getByTestId('a-logout'))

            await waitFor(() => expect(b.logout).toHaveBeenCalled())
            signedOutEverywhere(a)
            signedOutEverywhere(b)
            expect(localStorage.getItem(SIGN_OUT_STORAGE_KEY)).toBeNull()
            const announced = written.filter(([key]) => key === SIGN_OUT_STORAGE_KEY).map(([, value]) => value)
            expect(announced).toHaveLength(1)
            expect(announced[0]).toMatch(/^\d+$/)
        } finally {
            toOtherTabs.mockRestore()
        }
    })
})
