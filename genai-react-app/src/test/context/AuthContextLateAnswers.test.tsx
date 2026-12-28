import React from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { QueryClientProvider } from '@tanstack/react-query'
import { AuthProvider, useAuth } from '../../context/AuthContext'
import { queryClient } from '../../queryClient'
import { installIdentityBridge, removeMacBridge } from '../../pages/SettingsPage/settingsTestUtils'
import { HostIdentity, hostToken } from '../../utils/macBridge'
import { mockOnboardResponse } from '../fixtures/customerProfile'
import { createInstruction, createInstructionDraft } from '../../services/instructionService'
import { saveAIConfigPreferences } from '../../services/saveAIConfigService'
import { createMemory, memoriesCache } from '../../services/memoriesService'
import { useInstructionsList } from '../../hooks/queries/useInstructionsList'
import { rememberConversationPath, lastConversationPath } from '../../hooks/lastConversationPath'
import { loadHistoryCache, saveHistoryCache } from '../../components/widgets/ConversationHistoryWidget/historyCache'
import { loadRecentInstructionsCache, saveRecentInstructionsCache } from '../../components/common/InstructionPickerModal/recentInstructionsCache'
import { getInstructions, getInstructionsStamp } from '../../stores/instructionsStore'
import { getAiPreferences } from '../../stores/aiPreferencesStore'

const mockAuth0 = { isAuthenticated: false, isLoading: false, user: undefined, loginWithRedirect: jest.fn(), logout: jest.fn(), getAccessTokenSilently: jest.fn() }
jest.mock('@auth0/auth0-react', () => ({ Auth0Provider: ({ children }: any) => children, useAuth0: () => mockAuth0 }))
const mockOnboardCustomer = jest.fn()
jest.mock('../../services/onboardUserService', () => ({ onboardCustomer: (...args: any[]) => mockOnboardCustomer(...args) }))

const A: HostIdentity = { mode: 'signedIn', user: { id: 'cust-a', name: 'Ada', email: 'a@example.com' } }
const B: HostIdentity = { mode: 'signedIn', user: { id: 'cust-b', name: 'Ben', email: 'b@example.com' } }
const account = (customerId: string) => ({
    ...mockOnboardResponse,
    customerId,
    customerInstructions: undefined,
    aiConfigPreferences: { customerContext: `of ${customerId}` },
    cacheVersions: { instructions: 1, parts: 1 },
    onboardingCompleted: false,
    aiDataConsentRequired: true,
    aiDataConsentAt: undefined,
})
const instruction = (id: string) => ({ id, version: 1, name: id, instruction: `text of ${id}`, role: 'OWNER', usageCount: 0 })

let auth: ReturnType<typeof useAuth>
const Probe = () => {
    auth = useAuth()
    return <div data-testid="page">{`${auth.customerId} ${auth.isAuthenticated}`}</div>
}
const List = () => { useInstructionsList(); return null }

interface Call { url: string; token: string; answer(body: unknown): void }

/** The page's calls, each answered when the test says so. */
const calls: Call[] = []
const callTo = (part: string, token = 'cust-a') => {
    const found = calls.find(call => call.url.includes(part) && call.token === `Bearer ${hostToken(token)}`)
    if (!found) throw new Error(`no call to ${part}: ${calls.map(call => call.url).join(', ')}`)
    return found
}

const everythingKept = () => JSON.stringify([{ ...sessionStorage }, { ...localStorage }])

describe('an account switch in the Mac app', () => {
    const originalFetch = global.fetch
    beforeEach(() => {
        calls.length = 0
        localStorage.clear()
        sessionStorage.clear()
        queryClient.clear()
        mockOnboardCustomer.mockReset().mockImplementation(async (user: { sub: string }) => account(user.sub))
        global.fetch = jest.fn((url: string, init: any) => new Promise(resolve => {
            calls.push({
                url: String(url),
                token: init?.headers?.Authorization,
                answer: body => resolve({ ok: true, status: 200, headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body), clone() { return this } }),
            })
        })) as any
        jest.spyOn(console, 'error').mockImplementation(() => {})
    })
    afterEach(() => {
        removeMacBridge()
        global.fetch = originalFetch
        jest.restoreAllMocks()
    })

    async function pageOf(first: HostIdentity, list = false) {
        const bridge = installIdentityBridge(first)
        render(<QueryClientProvider client={queryClient}><AuthProvider><Probe />{list && <List />}</AuthProvider></QueryClientProvider>)
        await waitFor(() => expect(screen.getByTestId('page')).toHaveTextContent(`${(first as any).user.id} true`))
        return async (next: HostIdentity) => {
            act(() => bridge.announce(next))
            await waitFor(() => expect(screen.getByTestId('page')).toHaveTextContent(`${(next as any).user.id} true`))
        }
    }

    test("an agreement that is answered after the switch doesn't close the next account's consent screen, nor its setup", async () => {
        const switchTo = await pageOf(A)
        const agreed = auth.acceptAiDataConsent().catch(error => error)
        const finished = auth.completeOnboarding().catch(error => error)
        await waitFor(() => expect(calls).toHaveLength(2))
        await switchTo(B)
        await act(async () => {
            callTo('consent').answer({ aiDataConsentAt: '2026-12-28T00:00:00Z' })
            callTo('onboarding').answer({})
            expect([(await agreed).name, (await finished).name]).toEqual(['AbortError', 'AbortError'])
        })
        expect([auth.aiDataConsentRequired, auth.aiDataConsentAt, auth.onboardingCompleted]).toEqual([true, null, false])
    })

    test('what was created, changed or saved for one account and answered after the switch is not shown or kept as the next one\'s', async () => {
        const switchTo = await pageOf(A)
        const token = await auth.getAccessTokenSilently()
        const made = [
            createInstruction(token, {} as any),
            createInstructionDraft(token, { name: 'private to A' } as any),
            saveAIConfigPreferences(token, { aiConfigPreferences: { customerContext: 'private to A' } }),
            createMemory(token, 'private to A', 'FACT' as any, null),
        ].map(call => call.catch(error => error))
        await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(4))
        await switchTo(B)
        const before = everythingKept()
        await act(async () => {
            for (const call of calls) call.answer({ ...instruction('ins-of-a'), memory: { memoryId: 'mem-of-a', text: 'private to A' }, success: true })
            expect((await Promise.all(made)).map(error => error?.name)).toEqual(Array(4).fill('AbortError'))
        })
        expect(getInstructions()).toEqual([])
        expect(getInstructionsStamp().customerId).toBe('cust-b')
        expect(getAiPreferences()).toEqual({ customerContext: 'of cust-b' })
        expect(everythingKept()).toBe(before)
    })

    test("a list asked for before the switch and answered after it isn't the next account's", async () => {
        const switchTo = await pageOf(A, true)
        await waitFor(() => expect(calls).toHaveLength(1))
        await switchTo(B)
        await waitFor(() => expect(calls).toHaveLength(2))
        await act(async () => { calls[1].answer({ instructions: [instruction('ins-of-b')] }) })
        await waitFor(() => expect(getInstructions().map(i => i.id)).toEqual(['ins-of-b']))
        await act(async () => {
            calls[0].answer({ instructions: [instruction('ins-of-a')] })
            await new Promise(resolve => setTimeout(resolve, 20))
        })
        expect(getInstructions().map(i => i.id)).toEqual(['ins-of-b'])
        expect(getInstructionsStamp().customerId).toBe('cust-b')
        expect(everythingKept()).not.toContain('ins-of-a')
    })

    test('nothing the page kept of the account before stays: its lists, its last chats, what it had asked for', async () => {
        const switchTo = await pageOf(A)
        const history = { items: [{ conversationId: 'c-a' }], pinned: [], lastKey: null, hasMore: false, projects: [], projectItems: {} } as any
        saveHistoryCache('cust-a', 'chat', history)
        memoriesCache.save('cust-a', [{ memoryId: 'm-a' }] as any)
        saveRecentInstructionsCache('cust-a', [instruction('ins-of-a')] as any)
        rememberConversationPath('chat', 'c-a')
        rememberConversationPath('build', 'b-a')
        queryClient.setQueryData(['anything'], 'of A')

        await switchTo(B)

        expect(loadHistoryCache('cust-a', 'chat')).toBeNull()
        expect(memoriesCache.load('cust-a')).toBeNull()
        expect(loadRecentInstructionsCache('cust-a')).toBeNull()
        expect([lastConversationPath('chat'), lastConversationPath('build')]).toEqual([null, null])
        expect(queryClient.getQueryData(['anything'])).toBeUndefined()
        expect(everythingKept()).not.toMatch(/c-a|b-a|m-a|ins-of-a/)
    })
})
