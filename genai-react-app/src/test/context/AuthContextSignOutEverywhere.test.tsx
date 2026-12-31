import React from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import '@testing-library/jest-dom'
import { BroadcastChannel as NodeBroadcastChannel } from 'worker_threads'
import { AuthProvider, useAuth } from '../../context/AuthContext'
import { SIGNED_IN_AT_KEY, SIGNED_OUT_AT_KEY } from '../../utils/signOut'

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

// Where a tab that leaves a session goes: jsdom can't navigate
const mockOpenPage = jest.fn()
jest.mock('../../utils/signOut', () => {
    const actual = jest.requireActual('../../utils/signOut')
    return {
        ...actual,
        leaveEndedSession: (auth0: any, url: string) => actual.leaveEndedSession(auth0, url, mockOpenPage),
    }
})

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

/** One tab; tabs rendered one after another open their channels in that order. */
function renderTab(tab: string, auth0: TabAuth0) {
    return render(<MockTab.Provider value={auth0}><AuthProvider><Probe tab={tab} /></AuthProvider></MockTab.Provider>)
}

const settle = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)) })

/** A pageshow event; persisted is a page coming back from the back-forward cache. */
const pageShow = (persisted: boolean): Event => Object.assign(new Event('pageshow'), { persisted })

const setVisibility = (state: DocumentVisibilityState) =>
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })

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

    describe('days after an earlier sign-out on this device', () => {
        const DAYS_AGO = String(Date.now() - 3 * 86_400_000)

        /** What a browser hands every other tab when this one writes, removes or clears localStorage, in that order. */
        function asOtherTabsHearIt() {
            const { setItem, removeItem, clear } = Storage.prototype
            const heard = (event: StorageEventInit) => setTimeout(() => window.dispatchEvent(new StorageEvent('storage', event)), 0)
            const spies = [
                jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
                    const oldValue = this.getItem(key)
                    setItem.call(this, key, value)
                    if (this === localStorage && oldValue !== value) heard({ key, oldValue, newValue: value })
                }),
                jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(function (this: Storage, key: string) {
                    const oldValue = this.getItem(key)
                    removeItem.call(this, key)
                    if (this === localStorage && oldValue !== null) heard({ key, oldValue, newValue: null })
                }),
                jest.spyOn(Storage.prototype, 'clear').mockImplementation(function (this: Storage) {
                    clear.call(this)
                    if (this === localStorage) heard({ key: null, newValue: null })
                }),
            ]
            return { written: spies[0], cleared: spies[2], restore: () => spies.forEach(spy => spy.mockRestore()) }
        }

        async function twoTabs() {
            localStorage.setItem(SIGNED_OUT_AT_KEY, DAYS_AGO)
            localStorage.setItem('theme', 'dark')
            const a = tabAuth0('token-a')
            const b = tabAuth0('token-b')
            renderTabs(a, b)
            await waitFor(() => expect(screen.getByTestId('b-auth')).toHaveTextContent('SIGNED_IN'))
            await waitFor(() => expect(screen.getByTestId('a-auth')).toHaveTextContent('SIGNED_IN'))
            return { a, b }
        }

        const staysSignedIn = async (b: TabAuth0) => {
            await settle()
            expect(b.logout).not.toHaveBeenCalled()
            expect(b.revokeRefreshToken).not.toHaveBeenCalled()
            expect(mockOpenPage).not.toHaveBeenCalled()
            expect(screen.getByTestId('b-auth')).toHaveTextContent('SIGNED_IN')
            fireEvent.click(screen.getByTestId('b-get-token'))
            await waitFor(() => expect(screen.getByTestId('b-token')).toHaveTextContent('token-b'))
        }

        test("a tab whose session ends on its own clears the device's storage without a word of that sign-out", async () => {
            const { a, b } = await twoTabs()
            localStorage.setItem('left-by-anything', 'of the account')
            const others = asOtherTabsHearIt()
            try {
                a.getAccessTokenSilently.mockRejectedValue({ error: 'login_required' })
                fireEvent.click(screen.getByTestId('a-get-token'))
                await waitFor(() => expect(a.logout).toHaveBeenCalledWith({ logoutParams: { returnTo: window.location.origin }, openUrl: false }))

                await staysSignedIn(b)
                expect(others.cleared.mock.instances).not.toContain(localStorage)
                expect(others.written).not.toHaveBeenCalledWith(SIGNED_OUT_AT_KEY, expect.anything())
                expect(Object.keys(localStorage).sort()).toEqual([SIGNED_IN_AT_KEY, SIGNED_OUT_AT_KEY, 'theme'].sort())
                expect([localStorage.getItem(SIGNED_OUT_AT_KEY), localStorage.getItem('theme')]).toEqual([DAYS_AGO, 'dark'])
            } finally {
                others.restore()
            }
        })

        test('its time in a storage event, from a tab that cleared the storage and put it back, signs nobody out', async () => {
            const { b } = await twoTabs()
            sessionStorage.setItem('cust-1_draft', 'not sent yet')

            act(() => {
                window.dispatchEvent(new StorageEvent('storage', { key: null, newValue: null }))
                window.dispatchEvent(new StorageEvent('storage', { key: SIGNED_OUT_AT_KEY, oldValue: null, newValue: DAYS_AGO }))
            })

            await staysSignedIn(b)
            expect(sessionStorage.getItem('cust-1_draft')).toBe('not sent yet')
        })

        test.each([['with', NodeBroadcastChannel], ['without', undefined]])('a Log out from now signs the other tab out as one from now, %s BroadcastChannel', async (_with, channel) => {
            ;(window as any).BroadcastChannel = channel
            const { a, b } = await twoTabs()
            const others = asOtherTabsHearIt()
            try {
                fireEvent.click(screen.getByTestId('a-logout'))
                await waitFor(() => expect(b.logout).toHaveBeenCalled())
                await settle()
                signedOutEverywhere(a)
                signedOutEverywhere(b)
                // Never as a session somebody has begun since
                expect(mockOpenPage).not.toHaveBeenCalled()
                expect(Number(localStorage.getItem(SIGNED_OUT_AT_KEY))).toBeGreaterThan(Number(DAYS_AGO))
            } finally {
                others.restore()
            }
        })
    })

    test('without BroadcastChannel the other tabs hear of it through a storage event', async () => {
        ;(window as any).BroadcastChannel = undefined
        // The browser hands a localStorage write to every other tab of the origin as a storage event
        const setItem = Storage.prototype.setItem
        const written: [string, string][] = []
        const toOtherTabs = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
            setItem.call(this, key, value)
            written.push([key, value])
            if (key === SIGNED_OUT_AT_KEY) setTimeout(() => window.dispatchEvent(new StorageEvent('storage', { key, newValue: value })), 0)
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
            // One sign-out, at one time, which stays for a tab that slept through it
            const announced = new Set(written.filter(([key]) => key === SIGNED_OUT_AT_KEY).map(([, value]) => value))
            expect(announced.size).toBe(1)
            expect(localStorage.getItem(SIGNED_OUT_AT_KEY)).toMatch(/^\d+$/)
            expect(announced).toContain(localStorage.getItem(SIGNED_OUT_AT_KEY))
        } finally {
            toOtherTabs.mockRestore()
        }
    })
})

/** A BroadcastChannel whose tab can sleep, as a frozen tab does: what reaches it waits until it wakes. */
class SleepyBroadcastChannel {
    static open: SleepyBroadcastChannel[] = []
    onmessage: ((event: { data: unknown }) => void) | null = null
    asleep = false
    private waiting: unknown[] = []

    constructor(readonly name: string) {
        SleepyBroadcastChannel.open.push(this)
    }

    postMessage(message: unknown): void {
        for (const other of SleepyBroadcastChannel.open) {
            if (other !== this && other.name === this.name) other.receive(JSON.parse(JSON.stringify(message)))
        }
    }

    close(): void {
        SleepyBroadcastChannel.open = SleepyBroadcastChannel.open.filter(channel => channel !== this)
    }

    wake(): void {
        this.asleep = false
        for (const message of this.waiting.splice(0)) this.receive(message)
    }

    private receive(message: unknown): void {
        if (this.asleep) this.waiting.push(message)
        else setTimeout(() => this.onmessage?.({ data: message }), 0)
    }
}

describe('a tab that slept through a sign-out in another tab', () => {
    const originalBroadcastChannel = (window as any).BroadcastChannel

    beforeEach(() => {
        jest.clearAllMocks()
        localStorage.clear()
        sessionStorage.clear()
        mockOnboardCustomer.mockResolvedValue({ customerId: 'cust-1' })
        SleepyBroadcastChannel.open = []
        ;(window as any).BroadcastChannel = SleepyBroadcastChannel
        setVisibility('visible')
    })

    afterEach(() => {
        ;(window as any).BroadcastChannel = originalBroadcastChannel
        setVisibility('visible')
    })

    /** Tab A and tab B signed in, then B falls asleep and A logs out: B hears nothing of it. */
    async function signOutWhileTabBSleeps() {
        const a = tabAuth0('token-a')
        const b = tabAuth0('token-b')
        renderTab('a', a)
        renderTab('b', b)
        const [, channelB] = SleepyBroadcastChannel.open
        await waitFor(() => expect(screen.getByTestId('b-auth')).toHaveTextContent('SIGNED_IN'))
        await waitFor(() => expect(screen.getByTestId('a-auth')).toHaveTextContent('SIGNED_IN'))
        channelB.asleep = true

        fireEvent.click(screen.getByTestId('a-logout'))
        await waitFor(() => expect(a.logout).toHaveBeenCalled())
        await settle()
        expect(b.logout).not.toHaveBeenCalled()
        expect(screen.getByTestId('b-auth')).toHaveTextContent('SIGNED_IN')
        return { a, b, channelB }
    }

    test('asks for no token, and hands out none that was on its way, once somebody else may be signed in (UA-846)', async () => {
        const { b } = await signOutWhileTabBSleeps()
        localStorage.setItem(SIGNED_IN_AT_KEY, String(Date.now() + 1000))
        b.getAccessTokenSilently.mockClear().mockResolvedValue('token-of-the-next-account')

        fireEvent.click(screen.getByTestId('b-get-token'))

        await waitFor(() => expect(screen.getByTestId('b-token')).toHaveTextContent('login_required'))
        expect(b.getAccessTokenSilently).not.toHaveBeenCalled()
        expect(mockOpenPage).toHaveBeenCalledWith(window.location.origin)
    })

    test('a token asked for before the sign-out and answered after it is not handed out (UA-846)', async () => {
        const a = tabAuth0('token-a')
        const b = tabAuth0('token-b')
        renderTab('a', a)
        renderTab('b', b)
        await waitFor(() => expect(screen.getByTestId('b-auth')).toHaveTextContent('SIGNED_IN'))
        await waitFor(() => expect(screen.getByTestId('a-auth')).toHaveTextContent('SIGNED_IN'))
        SleepyBroadcastChannel.open[1].asleep = true
        let answer: (token: string) => void = () => {}
        b.getAccessTokenSilently.mockImplementation(() => new Promise(resolve => { answer = resolve }))
        fireEvent.click(screen.getByTestId('b-get-token'))

        fireEvent.click(screen.getByTestId('a-logout'))
        await waitFor(() => expect(a.logout).toHaveBeenCalled())
        await act(async () => answer('token-of-the-next-account'))

        await waitFor(() => expect(screen.getByTestId('b-token')).toHaveTextContent('login_required'))
    })

    test('signs out when it comes back from the back-forward cache', async () => {
        const { b } = await signOutWhileTabBSleeps()

        act(() => { window.dispatchEvent(pageShow(false)) })
        await settle()
        expect(b.logout).not.toHaveBeenCalled()

        act(() => { window.dispatchEvent(pageShow(true)) })

        await waitFor(() => expect(b.logout).toHaveBeenCalled())
        signedOutEverywhere(b)
        expect(screen.getByTestId('b-auth')).toHaveTextContent('SIGNED_OUT')
    })

    test('signs out when it comes back into view', async () => {
        const { b } = await signOutWhileTabBSleeps()

        setVisibility('hidden')
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        await settle()
        expect(b.logout).not.toHaveBeenCalled()

        setVisibility('visible')
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })

        await waitFor(() => expect(b.logout).toHaveBeenCalled())
        signedOutEverywhere(b)
        expect(screen.getByTestId('b-auth')).toHaveTextContent('SIGNED_OUT')
    })

    test('a sign-out it hears late leaves a session someone began after it alone', async () => {
        const { b, channelB } = await signOutWhileTabBSleeps()
        // Someone signs in again in a new tab, after the sign-out
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
        const c = tabAuth0('token-c')
        renderTab('c', c)
        await waitFor(() => expect(screen.getByTestId('c-auth')).toHaveTextContent('SIGNED_IN'))
        expect(Number(localStorage.getItem(SIGNED_IN_AT_KEY))).toBeGreaterThan(Number(localStorage.getItem(SIGNED_OUT_AT_KEY)))

        // Tab B wakes, and the message it was sent arrives now
        act(() => channelB.wake())

        await waitFor(() => expect(mockOpenPage).toHaveBeenCalledWith(window.location.origin))
        // Its own refresh token is revoked, and it leaves without ending the newer session
        expect(b.revokeRefreshToken).toHaveBeenCalledTimes(1)
        expect(b.logout).not.toHaveBeenCalled()
        expect(screen.getByTestId('b-auth')).toHaveTextContent('SIGNED_OUT')
        expect(c.logout).not.toHaveBeenCalled()
        expect(c.revokeRefreshToken).not.toHaveBeenCalled()
        expect(screen.getByTestId('c-auth')).toHaveTextContent('SIGNED_IN')
        // The newer session's account stays on the device
        expect(localStorage.getItem('customerId')).toBe('cust-1')

        // And it acts on that sign-out once
        act(() => { window.dispatchEvent(pageShow(true)) })
        await settle()
        expect(mockOpenPage).toHaveBeenCalledTimes(1)
    })

    test('a tab whose session began after the sign-out ignores it when it comes back into view', async () => {
        await signOutWhileTabBSleeps()
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 5)) })
        const c = tabAuth0('token-c')
        renderTab('c', c)
        await waitFor(() => expect(screen.getByTestId('c-auth')).toHaveTextContent('SIGNED_IN'))

        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        act(() => { window.dispatchEvent(pageShow(true)) })
        await settle()

        // Tab B, in the same window here, hears these too and leaves; tab C neither leaves nor signs out
        expect(c.logout).not.toHaveBeenCalled()
        expect(c.revokeRefreshToken).not.toHaveBeenCalled()
        expect(screen.getByTestId('c-auth')).toHaveTextContent('SIGNED_IN')
    })
})
