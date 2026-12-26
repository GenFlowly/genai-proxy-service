import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import * as auth0React from '@auth0/auth0-react'
import type { Context } from 'react'
import App from '../App'
import { clearEtagCache } from '../api/client'
import { SIGNED_IN_AT_KEY, SIGNED_OUT_AT_KEY } from '../config/signOut'
import { adminRoutes } from '../test/fixtures'
import { mockApi } from '../test/fetchMock'
import { TEST_TOKEN } from '../test/auth0Mock'
import { ThemeProvider } from './ThemeContext'

// Each tab gets its own Auth0 SDK, as each browser tab does: a provider of the tab's useAuth0 answer.
vi.mock('@auth0/auth0-react', async () => {
    const { createContext, useContext } = await import('react')
    const MockTab = createContext<unknown>(null)
    return {
        Auth0Provider: ({ children }: { children: unknown }) => children,
        useAuth0: () => useContext(MockTab),
        MockTab,
    }
})
const { MockTab } = auth0React as unknown as { MockTab: Context<unknown> }

// Where a tab that leaves a session goes: jsdom can't navigate
const { openPage } = vi.hoisted(() => ({ openPage: vi.fn() }))
vi.mock('../config/signOut', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../config/signOut')>()
    return {
        ...actual,
        leaveEndedSession: (auth0: Parameters<typeof actual.leaveEndedSession>[0], url: string) => actual.leaveEndedSession(auth0, url, openPage),
    }
})

type TabAuth0 = ReturnType<typeof tabAuth0>

function tabAuth0({ signedIn = true }: { signedIn?: boolean } = {}) {
    return {
        isAuthenticated: signedIn,
        isLoading: false,
        error: undefined,
        user: signedIn ? { sub: 'auth0|admin-test', email: 'admin@genflowly.com', name: 'Admin Tester' } : undefined,
        getAccessTokenSilently: vi.fn(async () => TEST_TOKEN),
        revokeRefreshToken: vi.fn(async () => undefined),
        logout: vi.fn(async () => undefined),
        loginWithRedirect: vi.fn(async () => undefined),
    }
}

function renderTab(auth0: TabAuth0, path = '/reports') {
    const view = render(
        <MockTab.Provider value={auth0}>
            <ThemeProvider>
                <MemoryRouter initialEntries={[path]}>
                    <App />
                </MemoryRouter>
            </ThemeProvider>
        </MockTab.Provider>
    )
    return within(view.container)
}

async function signOutIn(tab: ReturnType<typeof renderTab>) {
    const user = userEvent.setup()
    await user.click(await tab.findByTestId('user-avatar-button'))
    await user.click(tab.getByTestId('sign-out'))
}

function signedOutEverywhere(auth0: TabAuth0) {
    expect(auth0.logout).toHaveBeenCalledTimes(1)
    // Through Auth0's logout page, which ends the session a tab opened later would sign in from
    expect(auth0.logout).toHaveBeenCalledWith({ logoutParams: { returnTo: window.location.origin } })
    expect(auth0.revokeRefreshToken).toHaveBeenCalledTimes(1)
    // The refresh token is revoked while the SDK still holds it
    expect(auth0.revokeRefreshToken.mock.invocationCallOrder[0]).toBeLessThan(auth0.logout.mock.invocationCallOrder[0])
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })

describe('Sign out in one tab of the panel', () => {
    beforeEach(() => {
        clearEtagCache()
        mockApi(adminRoutes())
    })

    it('signs out every other tab: it hides the account, revokes its own refresh token and ends its Auth0 session', async () => {
        const posted = vi.spyOn(BroadcastChannel.prototype, 'postMessage')
        const a = tabAuth0()
        const b = tabAuth0()
        const tabA = renderTab(a)
        const tabB = renderTab(b)
        expect(await tabB.findByTestId('admin-shell')).toBeInTheDocument()

        await signOutIn(tabA)

        await waitFor(() => expect(b.logout).toHaveBeenCalled())
        signedOutEverywhere(a)
        signedOutEverywhere(b)
        expect(tabB.getByTestId('signing-out')).toBeInTheDocument()
        expect(tabB.queryByTestId('admin-shell')).not.toBeInTheDocument()
        expect(tabB.queryByText('admin@genflowly.com')).not.toBeInTheDocument()
        // The message names no account and carries no token
        expect(posted.mock.calls).toEqual([[{ type: 'signed-out' }]])
    })

    it('a tab mid-request when it hears of it neither crashes nor loops', async () => {
        let answerReports: () => void = () => {}
        const reportsHeld = new Promise<void>((resolve) => { answerReports = resolve })
        const routes = adminRoutes()
        mockApi({
            ...routes,
            'GET /api/v1/admin/reports': async () => {
                await reportsHeld
                return routes['GET /api/v1/admin/reports'] as { body: unknown }
            },
        })
        const a = tabAuth0()
        const b = tabAuth0()
        const tabA = renderTab(a, '/overview')
        const tabB = renderTab(b, '/reports')
        expect(await tabB.findByTestId('admin-shell')).toBeInTheDocument()

        await signOutIn(tabA)
        await waitFor(() => expect(b.logout).toHaveBeenCalled())
        await act(async () => answerReports())
        await settle()

        expect(tabB.getByTestId('signing-out')).toBeInTheDocument()
        signedOutEverywhere(b)
        expect(b.loginWithRedirect).not.toHaveBeenCalled()
        expect(a.logout).toHaveBeenCalledTimes(1)
    })

    it('a signed-out tab only forgets what it remembered, and can still sign in', async () => {
        const a = tabAuth0()
        const b = tabAuth0({ signedIn: false })
        const tabA = renderTab(a)
        const tabB = renderTab(b)

        await signOutIn(tabA)
        await waitFor(() => expect(a.logout).toHaveBeenCalled())
        await settle()

        expect(b.logout).not.toHaveBeenCalled()
        expect(b.revokeRefreshToken).not.toHaveBeenCalled()
        await userEvent.setup().click(tabB.getByRole('button', { name: 'Sign in' }))
        expect(b.loginWithRedirect).toHaveBeenCalled()
    })

    it('without BroadcastChannel the other tabs hear of it through a storage event', async () => {
        vi.stubGlobal('BroadcastChannel', undefined)
        // The browser hands a localStorage write to every other tab of the origin as a storage event
        const setItem = Storage.prototype.setItem
        const written: [string, string][] = []
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
            setItem.call(this, key, value)
            written.push([key, value])
            if (key === SIGNED_OUT_AT_KEY) setTimeout(() => window.dispatchEvent(new StorageEvent('storage', { key, newValue: value })), 0)
        })
        const a = tabAuth0()
        const b = tabAuth0()
        const tabA = renderTab(a)
        const tabB = renderTab(b)
        expect(await tabB.findByTestId('admin-shell')).toBeInTheDocument()

        await signOutIn(tabA)

        await waitFor(() => expect(b.logout).toHaveBeenCalled())
        signedOutEverywhere(a)
        signedOutEverywhere(b)
        // One sign-out, at one time, which stays for a tab that slept through it
        const announced = written.filter(([key]) => key === SIGNED_OUT_AT_KEY).map(([, value]) => value)
        expect(announced).toHaveLength(1)
        expect(announced[0]).toMatch(/^\d+$/)
        expect(localStorage.getItem(SIGNED_OUT_AT_KEY)).toBe(announced[0])
    })
})

/** A pageshow event; persisted is a page coming back from the back-forward cache. */
const pageShow = (persisted: boolean): Event => Object.assign(new Event('pageshow'), { persisted })

const setVisibility = (state: DocumentVisibilityState) =>
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state })

/** A BroadcastChannel whose tab can sleep, as a frozen tab does: what reaches it waits until it wakes. */
class SleepyBroadcastChannel {
    static open: SleepyBroadcastChannel[] = []
    onmessage: ((event: { data: unknown }) => void) | null = null
    asleep = false
    private waiting: unknown[] = []
    readonly name: string

    constructor(name: string) {
        this.name = name
        SleepyBroadcastChannel.open.push(this)
    }

    postMessage(message: unknown): void {
        for (const other of SleepyBroadcastChannel.open) {
            if (other !== this && other.name === this.name) other.receive(JSON.parse(JSON.stringify(message)))
        }
    }

    close(): void {
        SleepyBroadcastChannel.open = SleepyBroadcastChannel.open.filter((channel) => channel !== this)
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

describe('A panel tab that slept through a sign-out in another tab', () => {
    beforeEach(() => {
        clearEtagCache()
        mockApi(adminRoutes())
        SleepyBroadcastChannel.open = []
        vi.stubGlobal('BroadcastChannel', SleepyBroadcastChannel)
        setVisibility('visible')
    })

    /** Tabs A and B signed in, then B falls asleep and A signs out: B hears nothing of it. */
    async function signOutWhileTabBSleeps() {
        const a = tabAuth0()
        const b = tabAuth0()
        const tabA = renderTab(a)
        const tabB = renderTab(b)
        const [, channelB] = SleepyBroadcastChannel.open
        expect(await tabB.findByTestId('admin-shell')).toBeInTheDocument()
        channelB.asleep = true

        await signOutIn(tabA)
        await waitFor(() => expect(a.logout).toHaveBeenCalled())
        await settle()
        expect(b.logout).not.toHaveBeenCalled()
        expect(tabB.getByTestId('admin-shell')).toBeInTheDocument()
        return { b, tabB, channelB }
    }

    it('signs out when it comes back from the back-forward cache', async () => {
        const { b, tabB } = await signOutWhileTabBSleeps()

        act(() => { window.dispatchEvent(pageShow(false)) })
        await settle()
        expect(b.logout).not.toHaveBeenCalled()

        act(() => { window.dispatchEvent(pageShow(true)) })

        await waitFor(() => expect(b.logout).toHaveBeenCalled())
        signedOutEverywhere(b)
        expect(tabB.getByTestId('signing-out')).toBeInTheDocument()
    })

    it('signs out when it comes back into view', async () => {
        const { b, tabB } = await signOutWhileTabBSleeps()

        setVisibility('hidden')
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        await settle()
        expect(b.logout).not.toHaveBeenCalled()

        setVisibility('visible')
        act(() => { document.dispatchEvent(new Event('visibilitychange')) })

        await waitFor(() => expect(b.logout).toHaveBeenCalled())
        signedOutEverywhere(b)
        expect(tabB.getByTestId('signing-out')).toBeInTheDocument()
    })

    it('a sign-out it hears late leaves a session someone began after it alone', async () => {
        const { b, tabB, channelB } = await signOutWhileTabBSleeps()
        // Someone signs in again in a new tab, after the sign-out
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)) })
        const c = tabAuth0()
        const tabC = renderTab(c)
        expect(await tabC.findByTestId('admin-shell')).toBeInTheDocument()
        expect(Number(localStorage.getItem(SIGNED_IN_AT_KEY))).toBeGreaterThan(Number(localStorage.getItem(SIGNED_OUT_AT_KEY)))

        // Tab B wakes, and the message it was sent arrives now
        act(() => channelB.wake())

        await waitFor(() => expect(openPage).toHaveBeenCalledWith(window.location.origin))
        // Its own refresh token is revoked, and it leaves without ending the newer session
        expect(b.revokeRefreshToken).toHaveBeenCalledTimes(1)
        expect(b.logout).not.toHaveBeenCalled()
        expect(tabB.getByTestId('signing-out')).toBeInTheDocument()
        expect(c.logout).not.toHaveBeenCalled()
        expect(c.revokeRefreshToken).not.toHaveBeenCalled()
        expect(tabC.getByTestId('admin-shell')).toBeInTheDocument()
    })

    it('a tab whose session began after the sign-out ignores it when it comes back into view', async () => {
        await signOutWhileTabBSleeps()
        await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)) })
        const c = tabAuth0()
        const tabC = renderTab(c)
        expect(await tabC.findByTestId('admin-shell')).toBeInTheDocument()

        act(() => { document.dispatchEvent(new Event('visibilitychange')) })
        act(() => { window.dispatchEvent(pageShow(true)) })
        await settle()

        // Tab B, in the same window here, hears these too and leaves; tab C neither leaves nor signs out
        expect(c.logout).not.toHaveBeenCalled()
        expect(c.revokeRefreshToken).not.toHaveBeenCalled()
        expect(tabC.getByTestId('admin-shell')).toBeInTheDocument()
    })
})
