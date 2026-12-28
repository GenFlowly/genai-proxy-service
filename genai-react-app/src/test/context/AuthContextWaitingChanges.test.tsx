import React from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { MemoryRouter } from 'react-router'
import { QueryClientProvider } from '@tanstack/react-query'
import { HostRefusalNotice } from '../../components/common/HostRefusalNotice/HostRefusalNotice'
import { ToastProvider, useToast } from '../../context/ToastContext'
import { AuthProvider, useAuth } from '../../context/AuthContext'
import { queryClient } from '../../queryClient'
import { FakeHostIdentityBridge, installIdentityBridge, removeMacBridge } from '../../pages/SettingsPage/settingsTestUtils'
import { saveSharing } from '../../services/sharingService'
import { clearHostRefusal } from '../../stores/hostRefusalStore'
import { HostIdentity, LOCAL_IDENTITY } from '../../utils/macBridge'
import { SIGNED_OUT_AT_KEY } from '../../utils/signOut'
import { mockOnboardResponse } from '../fixtures/customerProfile'

const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub }))}.s`
let mockToken = ''
const mockAuth0: any = { isLoading: false, loginWithRedirect: async () => {}, logout: async () => {}, revokeRefreshToken: async () => {}, getAccessTokenSilently: async () => mockToken }
jest.mock('@auth0/auth0-react', () => ({ Auth0Provider: ({ children }: any) => children, useAuth0: () => mockAuth0 }))
jest.mock('../../services/onboardUserService', () => ({ onboardCustomer: async (user: { sub: string }) => ({ ...mockOnboardResponse, customerId: user.sub, onboardingCompleted: true }) }))
jest.mock('../../utils/signOut', () => {
    const actual = jest.requireActual('../../utils/signOut')
    return { ...actual, leaveTakenOverTab: () => {}, leaveEndedSession: async () => {} }
})

const A: HostIdentity = { mode: 'signedIn', user: { id: 'cust-a', name: 'Ada', email: 'a@example.com' } }
const B: HostIdentity = { mode: 'signedIn', user: { id: 'cust-b', name: 'Ben', email: 'b@example.com' } }
const person = (customerId: string) => ({ customerId, username: customerId.toLowerCase() })

let auth: ReturnType<typeof useAuth>
let toasts: ReturnType<typeof useToast>
let bridge: FakeHostIdentityBridge
const Probe = () => {
    auth = useAuth()
    toasts = useToast()
    return <div data-testid="page">{String(auth.customerId)}</div>
}

type Way = [string, 'Mac app' | 'browser', () => unknown]
const WAYS: Way[] = [
    ['a switch to another account', 'Mac app', () => bridge.announce(B)],
    ['a sign-out', 'Mac app', () => bridge.announce(LOCAL_IDENTITY)],
    ['a sign-out', 'browser', () => auth.logout({ returnTo: window.location.origin })],
    ['a session that ended', 'browser', () => auth.logout({ returnTo: window.location.origin, localOnly: true })],
    ['a sign-out in another tab', 'browser', () => {
        const newValue = String(Date.now())
        localStorage.setItem(SIGNED_OUT_AT_KEY, newValue)
        window.dispatchEvent(new StorageEvent('storage', { key: SIGNED_OUT_AT_KEY, newValue }))
    }],
    ["somebody else's sign-in", 'browser', () => {
        mockToken = jwt('cust-b')
        return auth.getAccessTokenSilently().catch(() => {})
    }],
]

describe('a change that waits to be sent again when its account leaves the page (UA-851, UA-852)', () => {
    const originalFetch = global.fetch

    beforeEach(() => {
        localStorage.clear()
        sessionStorage.clear()
        queryClient.clear()
        clearHostRefusal()
        Object.assign(mockAuth0, { isAuthenticated: false, user: undefined })
        jest.spyOn(console, 'warn').mockImplementation(() => {})
        jest.spyOn(console, 'error').mockImplementation(() => {})
    })
    afterEach(() => {
        jest.useRealTimers()
        removeMacBridge()
        global.fetch = originalFetch
        jest.restoreAllMocks()
    })

    async function pageOfA(where: Way[1]) {
        if (where === 'Mac app') bridge = installIdentityBridge(A)
        else Object.assign(mockAuth0, { isAuthenticated: true, user: { sub: 'cust-a', email: 'a@example.com' } })
        mockToken = jwt('cust-a')
        render(
            <QueryClientProvider client={queryClient}><MemoryRouter><AuthProvider>
                <ToastProvider><HostRefusalNotice /><Probe /></ToastProvider>
            </AuthProvider></MemoryRouter></QueryClientProvider>,
        )
        await waitFor(() => expect(screen.getByTestId('page')).toHaveTextContent('cust-a'))
        jest.useFakeTimers()
    }
    /** The changes of access asked for; the first [failing] answer 500. */
    function accessServer(failing: number) {
        const asked: string[] = []
        global.fetch = jest.fn(async (address: string, init: RequestInit = {}) => {
            const url = new URL(String(address), 'http://server')
            if (!url.pathname.endsWith('/share')) return new Response('{}')
            asked.push(`${init.method} ${init.method === 'POST' ? JSON.parse(String(init.body)).targetCustomerId : url.searchParams.get('targetCustomerId')}`)
            return new Response('{}', { status: failing-- > 0 ? 500 : 200 })
        }) as any
        return asked
    }
    const pass = async (ms: number) => {
        for (let done = 0; done < ms; done += 50) await act(async () => { jest.advanceTimersByTime(50) })
    }

    test.each(WAYS)('%s in the %s: access that is still being given is given no more, nor to the next person', async (_way, where, leave) => {
        await pageOfA(where)
        const asked = accessServer(1)
        const token = await auth.getAccessTokenSilently()
        // As a page does with a failure of its own
        const saved = saveSharing(token, 'conversation', 'C1', [person('CU-2'), person('CU-3')], [], false)
            .catch(error => { toasts.showToast(`Couldn't save: ${error.message}`); return error })
        await pass(100)
        expect(asked).toEqual(['POST CU-2'])

        await act(async () => { await leave() })
        await pass(2000)
        expect(await saved).toMatchObject({ name: 'AbortError' })
        const before = where === 'Mac app' ? 'you switched accounts' : 'you were signed out'
        expect(screen.queryAllByRole('status').map(notice => notice.textContent)).toEqual([
            `A change you made before ${before} may not have been done.`,
            `A change you made before ${before} wasn't done.`,
        ].map(words => expect.stringContaining(words)))

        await pass(10_000)
        expect(asked).toEqual(['POST CU-2'])
    })

    test.each(WAYS)('%s in the %s: a removal that waits for the answer to an older grant is never sent', async (_way, where, leave) => {
        await pageOfA(where)
        const asked = accessServer(0)
        const server = global.fetch
        let answer = (_response: Response) => {}
        global.fetch = jest.fn(async (address: string, init: RequestInit = {}) => {
            const done = await server(address, init)
            return init.method === 'POST' ? new Promise<Response>(resolve => { answer = resolve }) : done
        }) as any
        const token = await auth.getAccessTokenSilently()
        const given = saveSharing(token, 'conversation', 'C3', [person('PUBLIC')], [], true).catch(error => error)
        await pass(100)
        const removed = saveSharing(token, 'conversation', 'C3', [], [], true).catch(error => error)
        await pass(1000)
        expect(asked).toEqual(['POST PUBLIC'])

        await act(async () => { await leave() })
        // The wait ends there, not at its limit or with the answer.
        expect(await Promise.race([removed, pass(1000)])).toMatchObject({ name: 'AbortError' })
        await act(async () => { answer(new Response('{}')) })
        await given
        await pass(35_000)
        expect(asked).toEqual(['POST PUBLIC'])
    })

    test.each(WAYS)("%s in the %s: the next person's save for nobody asks nothing about those the one before gave access", async (_way, where, leave) => {
        await pageOfA(where)
        const asked = accessServer(0)
        await saveSharing(await auth.getAccessTokenSilently(), 'conversation', 'C2', [person('CU-2')], [], true)
        await act(async () => { await leave() })
        asked.length = 0
        await saveSharing(jwt('cust-b'), 'conversation', 'C2', [], [], true)
        expect(asked).toEqual(['DELETE PUBLIC'])
    })
})
