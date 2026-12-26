import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MemoryRouter } from 'react-router-dom'
import * as auth0React from '@auth0/auth0-react'
import type { Context } from 'react'
import App from '../App'
import { clearEtagCache } from '../api/client'
import { SIGN_OUT_STORAGE_KEY } from '../config/signOut'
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
            if (key === SIGN_OUT_STORAGE_KEY) setTimeout(() => window.dispatchEvent(new StorageEvent('storage', { key, newValue: value })), 0)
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
        expect(localStorage.getItem(SIGN_OUT_STORAGE_KEY)).toBeNull()
        const announced = written.filter(([key]) => key === SIGN_OUT_STORAGE_KEY).map(([, value]) => value)
        expect(announced).toHaveLength(1)
        expect(announced[0]).toMatch(/^\d+$/)
    })
})
