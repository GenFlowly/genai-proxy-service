import React from 'react'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { AuthProvider, useAuth } from '../../context/AuthContext'
import { installIdentityBridge, removeMacBridge } from '../../pages/SettingsPage/settingsTestUtils'
import { HOST_TOKEN_MARKER, HostIdentity, LOCAL_IDENTITY, type MacEngineState } from '../../utils/macBridge'
import { mockOnboardResponse } from '../fixtures/customerProfile'

const mockAuth0 = {
    loginWithRedirect: jest.fn(),
    logout: jest.fn(),
    getAccessTokenSilently: jest.fn(),
}
jest.mock('@auth0/auth0-react', () => ({
    Auth0Provider: ({ children }: any) => children,
    useAuth0: () => ({
        isAuthenticated: false,
        isLoading: false,
        user: undefined,
        ...mockAuth0,
    }),
}))

const mockOnboardCustomer = jest.fn()
jest.mock('../../services/onboardUserService', () => ({
    onboardCustomer: (...args: any[]) => mockOnboardCustomer(...args),
}))
jest.mock('../../services/instructionService', () => ({
    getCustomerInstructions: jest.fn(),
}))

const ACCOUNT = { id: 'cust-9', name: 'Ada', email: 'ada@example.com', picture: 'https://example.com/ada.png' }
const CACHED: HostIdentity = { mode: 'cached', user: ACCOUNT }
const SIGNED_IN: HostIdentity = { mode: 'signedIn', user: ACCOUNT }

function Probe(): React.ReactElement {
    const auth = useAuth()
    const [token, setToken] = React.useState('')
    return (
        <div>
            <div data-testid="loading">{auth.isLoading ? 'LOADING' : 'READY'}</div>
            <div data-testid="session">{auth.isSessionAuthenticated ? 'SESSION' : 'NO-SESSION'}</div>
            <div data-testid="strict">{auth.isAuthenticated ? 'AUTHED' : 'ANON'}</div>
            <div data-testid="signed-out">{auth.isSignedOut ? 'OUT' : 'IN'}</div>
            <div data-testid="mode">{auth.hostIdentity?.mode ?? 'none'}</div>
            <div data-testid="user">{auth.user ? `${auth.user.sub}|${auth.user.name}|${auth.user.email}|${auth.user.picture ?? ''}` : 'no-user'}</div>
            <div data-testid="customer">{auth.customerId ?? 'no-customer'}</div>
            <div data-testid="can-share">{String(auth.entitlements.canShare)}</div>
            <div data-testid="token">{token}</div>
            <button data-testid="get-token" onClick={() => { void auth.getAccessTokenSilently().then(setToken) }}>token</button>
            <button data-testid="login" onClick={() => { void auth.loginWithRedirect() }}>login</button>
            <button data-testid="logout" onClick={() => auth.logout({ returnTo: 'http://localhost' })}>logout</button>
            <button data-testid="logout-local" onClick={() => auth.logout({ returnTo: 'http://localhost', localOnly: true })}>local logout</button>
        </div>
    )
}

const renderProbe = () => render(<AuthProvider><Probe /></AuthProvider>)

const expectNoAuth0Calls = () => {
    expect(mockAuth0.loginWithRedirect).not.toHaveBeenCalled()
    expect(mockAuth0.logout).not.toHaveBeenCalled()
    expect(mockAuth0.getAccessTokenSilently).not.toHaveBeenCalled()
}

describe('AuthContext under a host identity', () => {
    beforeEach(() => {
        jest.clearAllMocks()
        localStorage.clear()
        mockOnboardCustomer.mockResolvedValue(mockOnboardResponse)
    })
    afterEach(() => removeMacBridge())

    test('without a bridge the page is signed out as always, and no host identity is announced', async () => {
        renderProbe()
        expect(screen.getByTestId('loading')).toHaveTextContent('READY')
        expect(screen.getByTestId('signed-out')).toHaveTextContent('OUT')
        expect(screen.getByTestId('mode')).toHaveTextContent('none')
        await act(async () => { await Promise.resolve() })
        expect(mockOnboardCustomer).not.toHaveBeenCalled()
    })

    test('a bridge that says none leaves the sign-in to the page', async () => {
        installIdentityBridge({ mode: 'none' })
        renderProbe()
        expect(screen.getByTestId('loading')).toHaveTextContent('LOADING')
        await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('READY'))
        expect(screen.getByTestId('signed-out')).toHaveTextContent('OUT')
        expect(screen.getByTestId('mode')).toHaveTextContent('none')
        expect(mockOnboardCustomer).not.toHaveBeenCalled()
    })

    test.each<[string, HostIdentity, string]>([
        ['local', LOCAL_IDENTITY, 'local|This Mac||'],
        ['cached', CACHED, 'cust-9|Ada|ada@example.com|https://example.com/ada.png'],
        ['signedIn', SIGNED_IN, 'cust-9|Ada|ada@example.com|https://example.com/ada.png'],
    ])('%s: the page is that identity, syncs /onboard with the marker token, and never asks Auth0', async (_mode, identity, user) => {
        installIdentityBridge(identity)
        renderProbe()
        await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent('SESSION'))
        expect(screen.getByTestId('mode')).toHaveTextContent(identity.mode)
        expect(screen.getByTestId('signed-out')).toHaveTextContent('IN')
        await waitFor(() => expect(mockOnboardCustomer).toHaveBeenCalledTimes(1))
        const [sent, token] = mockOnboardCustomer.mock.calls[0]
        expect(token).toBe(HOST_TOKEN_MARKER)
        expect(sent.sub).toBe(identity.mode === 'local' ? 'local' : 'cust-9')
        await waitFor(() => expect(screen.getByTestId('strict')).toHaveTextContent('AUTHED'))
        expect(screen.getByTestId('customer')).toHaveTextContent(mockOnboardResponse.customerId)
        fireEvent.click(screen.getByTestId('get-token'))
        await waitFor(() => expect(screen.getByTestId('token')).toHaveTextContent(HOST_TOKEN_MARKER))
        expectNoAuth0Calls()
        expect(screen.getByTestId('user').textContent).toContain(user.split('|')[0])
    })

    test.each<[string, HostIdentity, string]>([
        ['local', LOCAL_IDENTITY, 'false'],
        ['cached', CACHED, 'false'],
        ['signedIn', SIGNED_IN, 'true'],
    ])('%s: sharing is offered only with an account the cloud can reach', async (_mode, identity, canShare) => {
        installIdentityBridge(identity)
        renderProbe()
        await waitFor(() => expect(screen.getByTestId('strict')).toHaveTextContent('AUTHED'))
        expect(screen.getByTestId('can-share')).toHaveTextContent(canShare)
    })

    test('an account call that failed while the engine started is repeated once it is ready, and one that went well is not (UA-823)', async () => {
        const engine: { say?: (state: MacEngineState) => void } = {}
        const stop = jest.fn()
        installIdentityBridge(LOCAL_IDENTITY, {
            folders: jest.fn(),
            engineState: jest.fn().mockResolvedValue({ kind: 'starting' }),
            onEngine: jest.fn((say: (state: MacEngineState) => void) => { engine.say = say; return stop }),
            exportDiagnostics: jest.fn(),
        })
        mockOnboardCustomer.mockRejectedValueOnce(new Error('ENGINE_STARTING'))
        const { unmount } = renderProbe()
        await waitFor(() => expect(mockOnboardCustomer).toHaveBeenCalledTimes(1))
        await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('READY'))
        expect(screen.getByTestId('strict')).toHaveTextContent('ANON')

        await act(async () => engine.say?.({ kind: 'degraded', restarts: 1 }))
        expect(mockOnboardCustomer).toHaveBeenCalledTimes(1)
        await act(async () => engine.say?.({ kind: 'ready', version: '1.0.0' }))
        await waitFor(() => expect(screen.getByTestId('strict')).toHaveTextContent('AUTHED'))
        await act(async () => engine.say?.({ kind: 'ready', version: '1.0.0' }))
        expect(mockOnboardCustomer).toHaveBeenCalledTimes(2)
        unmount()
        expect(stop).toHaveBeenCalled()
    })

    test("the host's name and picture show where the account has none", async () => {
        installIdentityBridge(CACHED)
        mockOnboardCustomer.mockResolvedValue({ ...mockOnboardResponse, customerName: undefined, customerPicture: undefined })
        renderProbe()
        await waitFor(() => expect(screen.getByTestId('strict')).toHaveTextContent('AUTHED'))
        expect(screen.getByTestId('user')).toHaveTextContent('cust-9|Ada|ada@example.com|https://example.com/ada.png')
    })

    test('an identity change flips the context without a reload and syncs the new account', async () => {
        const bridge = installIdentityBridge(LOCAL_IDENTITY)
        renderProbe()
        await waitFor(() => expect(screen.getByTestId('strict')).toHaveTextContent('AUTHED'))
        expect(screen.getByTestId('mode')).toHaveTextContent('local')
        mockOnboardCustomer.mockResolvedValue({ ...mockOnboardResponse, customerId: 'cust-9', customerName: 'Ada' })

        act(() => bridge.announce(SIGNED_IN))

        expect(screen.getByTestId('mode')).toHaveTextContent('signedIn')
        await waitFor(() => expect(mockOnboardCustomer).toHaveBeenCalledTimes(2))
        expect(mockOnboardCustomer.mock.calls[1][0].sub).toBe('cust-9')
        await waitFor(() => expect(screen.getByTestId('customer')).toHaveTextContent('cust-9'))
        expect(screen.getByTestId('user')).toHaveTextContent('cust-9|Ada|')

        act(() => bridge.announce({ mode: 'none' }))
        expect(screen.getByTestId('mode')).toHaveTextContent('none')
        expect(screen.getByTestId('signed-out')).toHaveTextContent('OUT')
        expect(screen.getByTestId('customer')).toHaveTextContent('no-customer')
        expectNoAuth0Calls()
    })

    test("Log in is the host's sign-in and Log out the host's sign-out; a session refusal signs nothing out", async () => {
        const bridge = installIdentityBridge(LOCAL_IDENTITY)
        renderProbe()
        await waitFor(() => expect(screen.getByTestId('strict')).toHaveTextContent('AUTHED'))

        fireEvent.click(screen.getByTestId('login'))
        await waitFor(() => expect(bridge.signIn).toHaveBeenCalledTimes(1))

        fireEvent.click(screen.getByTestId('logout-local'))
        expect(bridge.signOut).not.toHaveBeenCalled()
        expect(screen.getByTestId('strict')).toHaveTextContent('AUTHED')

        fireEvent.click(screen.getByTestId('logout'))
        expect(bridge.signOut).toHaveBeenCalledTimes(1)
        expectNoAuth0Calls()
    })

    test('a failed /onboard is retried, not taken for an expired session', async () => {
        jest.useFakeTimers()
        try {
            installIdentityBridge(LOCAL_IDENTITY)
            mockOnboardCustomer.mockRejectedValueOnce(new Error('Backend sync failed: 401 Unauthorized'))
            renderProbe()
            await act(async () => { await Promise.resolve() })
            await act(async () => { await Promise.resolve() })
            expect(mockOnboardCustomer).toHaveBeenCalledTimes(1)
            expect(screen.getByTestId('session')).toHaveTextContent('SESSION')
            await act(async () => { jest.advanceTimersByTime(45_000) })
            expect(mockOnboardCustomer).toHaveBeenCalledTimes(2)
            expectNoAuth0Calls()
        } finally {
            jest.useRealTimers()
        }
    })

    test('a bridge that cannot say who the app is leaves the sign-in to the page', async () => {
        installIdentityBridge(LOCAL_IDENTITY, { identity: jest.fn().mockRejectedValue(new Error('ipc down')) })
        jest.spyOn(console, 'error').mockImplementation(() => {})
        renderProbe()
        await waitFor(() => expect(screen.getByTestId('loading')).toHaveTextContent('READY'))
        expect(screen.getByTestId('mode')).toHaveTextContent('none')
        expect(screen.getByTestId('signed-out')).toHaveTextContent('OUT')
    })
})
