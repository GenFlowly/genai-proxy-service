import React from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom'
import { MemoryRouter } from 'react-router'
import { QueryClientProvider } from '@tanstack/react-query'
import AppContent from '../AppContent'
import { AuthProvider, useAuth } from '../context/AuthContext'
import { queryClient } from '../queryClient'
import DeleteMemoryDialog from '../pages/MemoryPage/components/DeleteMemoryDialog'
import { MacAccountSettings } from '../pages/SettingsPage/components/macApp/MacAccountSettings'
import { FakeHostIdentityBridge, installIdentityBridge, removeMacBridge } from '../pages/SettingsPage/settingsTestUtils'
import { clearHostRefusal, recordHostRefusal } from '../stores/hostRefusalStore'
import { HostIdentity, hostToken, LOCAL_IDENTITY } from '../utils/macBridge'
import { mockOnboardResponse } from './fixtures/customerProfile'

const mockAuth0 = { isAuthenticated: false, isLoading: false, user: undefined, loginWithRedirect: jest.fn(), logout: jest.fn(), getAccessTokenSilently: jest.fn() }
jest.mock('@auth0/auth0-react', () => ({ Auth0Provider: ({ children }: any) => children, useAuth0: () => mockAuth0 }))
jest.mock('../services/onboardUserService', () => ({ onboardCustomer: jest.fn() }))
jest.mock('../context/AIContext', () => ({ AIProvider: ({ children }: any) => <>{children}</> }))
jest.mock('../context/ConversationContext', () => ({ ConversationProvider: ({ children }: any) => <>{children}</> }))
jest.mock('../hooks/useDefaultsPrefetch', () => ({ useDefaultsPrefetch: () => undefined }))
jest.mock('../components/common/ServiceWorkerUpdateNotifier/ServiceWorkerUpdateNotifier', () => () => null)
jest.mock('../components/common/CodingAgentModelGuard/CodingAgentModelGuard', () => () => null)
jest.mock('../components/sections/L1Menu/AppMenuOverlay', () => ({ AppMenuOverlay: () => null }))
jest.mock('../components/AppFooter/AppFooter', () => () => null)
jest.mock('../components/onboarding/OnboardingWizard', () => ({ OnboardingWizard: () => <div data-testid="wizard" /> }))
jest.mock('../components/onboarding/AiDataConsentScreen', () => ({ AiDataConsentScreen: () => <div data-testid="consent" /> }))
jest.mock('../pages/ChatPage', () => () => <div data-testid="chat-page" />)
jest.mock('../pages/MemoryPage/MemoryPage', () => () => <MockMemoryPage />)
jest.mock('../pages/SettingsPage/SettingsPage', () => () => <MockSettingsPage />)
const { onboardCustomer } = jest.requireMock('../services/onboardUserService') as { onboardCustomer: jest.Mock }

const A: HostIdentity = { mode: 'signedIn', user: { id: 'cust-a', name: 'Ada', email: 'a@example.com' } }
const B: HostIdentity = { mode: 'signedIn', user: { id: 'cust-b', name: 'Ben', email: 'b@example.com' } }
const MEMORY = { memoryId: 'mem-1', text: 'private to A', placements: [{ projectId: null }] } as any

function MockMemoryPage() {
    return <div data-testid={`memory-page-of-${useAuth().user?.sub}`}><DeleteMemoryDialog memory={MEMORY} from={MEMORY.placements[0]} onClose={() => undefined} /></div>
}
function MockSettingsPage() {
    return <div data-testid={`settings-page-of-${useAuth().user?.sub}`}><MacAccountSettings /></div>
}

/** The answer to the page's deletion, given when the test says so. */
let answerDeletion: (status: number, body: object) => void

describe('what a page says of a change once another account is on it (UA-852)', () => {
    const originalFetch = global.fetch
    let bridge: FakeHostIdentityBridge

    beforeEach(() => {
        localStorage.clear()
        sessionStorage.clear()
        queryClient.clear()
        clearHostRefusal()
        onboardCustomer.mockImplementation(async (user: { sub: string }) => ({ ...mockOnboardResponse, customerId: user.sub, onboardingCompleted: true, aiDataConsentRequired: false }))
        global.fetch = jest.fn((_url: string, init: any) => init?.method === 'DELETE'
            ? new Promise(resolve => {
                answerDeletion = (status, body) => resolve({ ok: status < 400, status, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body), clone() { return this } })
            })
            : new Promise(() => undefined)) as any
        jest.spyOn(console, 'error').mockImplementation(() => undefined)
    })
    afterEach(() => {
        removeMacBridge()
        global.fetch = originalFetch
        jest.restoreAllMocks()
    })

    async function pageOfA(at: string, page: string, overrides: Record<string, unknown> = {}) {
        bridge = installIdentityBridge(A, overrides)
        render(<QueryClientProvider client={queryClient}><MemoryRouter initialEntries={[at]}><AuthProvider><AppContent /></AuthProvider></MemoryRouter></QueryClientProvider>)
        await screen.findByTestId(`${page}-of-cust-a`)
    }

    async function deleteOnPageOfA() {
        await pageOfA('/memory', 'memory-page')
        await userEvent.click(screen.getByTestId('memory-delete-confirm'))
        await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
            method: 'DELETE', headers: expect.objectContaining({ Authorization: `Bearer ${hostToken('cust-a')}` }),
        })))
    }

    async function answered(status: number, body: object) {
        await act(async () => {
            answerDeletion(status, body)
            await new Promise(resolve => setTimeout(resolve, 20))
        })
    }

    const switchToB = async (page: string) => {
        act(() => bridge.announce(B))
        await screen.findByTestId(`${page}-of-cust-b`)
    }
    const notices = () => screen.queryAllByRole('status').map(notice => notice.textContent)

    test('a deletion is said to be done, or to have failed, to the account that asked for it', async () => {
        await deleteOnPageOfA()
        await answered(200, { deleted: true })
        expect(notices()).toEqual([expect.stringContaining('Memory deleted')])
    })

    test('one that was done is not said to have failed on the next page', async () => {
        await deleteOnPageOfA()
        await switchToB('memory-page')
        await answered(200, { deleted: true })
        expect(notices()).toEqual([])
    })

    test('nor in the moment between the announcement and the next page', async () => {
        await deleteOnPageOfA()
        await act(async () => {
            bridge.announce(B)
            answerDeletion(200, { deleted: true })
            await new Promise(resolve => setTimeout(resolve, 20))
        })
        await screen.findByTestId('memory-page-of-cust-b')
        expect(notices()).toEqual([])
    })

    test("what the page before said doesn't stay on the next one", async () => {
        await deleteOnPageOfA()
        await answered(400, { error: 'x' })
        await waitFor(() => expect(notices()).toEqual([expect.stringContaining("Couldn't delete the memory.")]))
        await switchToB('memory-page')
        expect(notices()).toEqual([])
    })

    test('one the host refused is told, in the words for it alone', async () => {
        await deleteOnPageOfA()
        await switchToB('memory-page')
        await answered(409, { code: 'ACCOUNT_CHANGED' })
        expect(notices()).toEqual([expect.stringContaining("You switched accounts, so this wasn't done.")])
    })

    test.each([
        [404, {}, "A change you made before you switched accounts wasn't done."],
        [503, { code: 'OFFLINE', params: { feature: 'memories' } }, 'A change you made before you switched accounts may not have been done.'],
    ])('one that failed is told once, without a word of what it was: %s', async (status, body, words) => {
        await deleteOnPageOfA()
        await switchToB('memory-page')
        await answered(status, body)
        expect(notices()).toEqual([expect.stringContaining(words)])
    })

    test("nothing else the app said stays over the next account's consent screen", async () => {
        await pageOfA('/memory', 'memory-page')
        act(() => { recordHostRefusal({ code: 'LOGIN_REQUIRED', params: { feature: 'sharing' } }) })
        expect(notices()).toEqual([expect.stringContaining('Sign in to use sharing.')])
        onboardCustomer.mockResolvedValue({ ...mockOnboardResponse, customerId: 'cust-b', onboardingCompleted: true, aiDataConsentRequired: true })
        act(() => bridge.announce(B))
        await screen.findByTestId('consent')
        expect(notices()).toEqual([])
    })

    test('the next account hears of its own', async () => {
        await deleteOnPageOfA()
        await switchToB('memory-page')
        await userEvent.click(screen.getByTestId('memory-delete-confirm'))
        await waitFor(() => expect((global.fetch as jest.Mock).mock.calls.filter(([, init]) => init?.method === 'DELETE')).toHaveLength(2))
        await answered(200, { deleted: true })
        expect(notices()).toEqual([expect.stringContaining('Memory deleted')])
    })

    test.each([
        ['This Mac on the page', 'settings-page-of-local', {}],
        ['the consent screen', 'consent', { aiDataConsentRequired: true }],
        ['the setup', 'wizard', { onboardingCompleted: false }],
    ])('a sign-out says which keys left this Mac, though it ends with %s', async (_what, shown, thisMac) => {
        onboardCustomer.mockImplementation(async (user: { sub: string }) => ({
            ...mockOnboardResponse, customerId: user.sub, onboardingCompleted: true, aiDataConsentRequired: false, ...(user.sub === 'cust-a' ? {} : thisMac),
        }))
        const signOut = jest.fn(async () => {
            bridge.announce(LOCAL_IDENTITY)
            await screen.findByTestId(shown)
            return { keysRemoved: 2 }
        })
        const none = async () => undefined
        await pageOfA('/settings/mac', 'settings-page', {
            signOut, syncStatus: async () => null, partitions: async () => [], onSyncStatus: () => () => undefined,
            syncNow: none, attachLocalData: none, dismissAttachOffer: none, removeAccountData: none, onAttachOffer: () => () => undefined,
        })
        await userEvent.click(await screen.findByTestId('mac-account-sign-out'))
        await waitFor(() => expect(notices()).toEqual([expect.stringContaining('Your keys for Ada were removed from this Mac.')]))
        expect(signOut).toHaveBeenCalledTimes(1)
    })
})
