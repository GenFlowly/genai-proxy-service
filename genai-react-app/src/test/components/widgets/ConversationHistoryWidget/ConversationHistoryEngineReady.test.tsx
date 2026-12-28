import React from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import '@testing-library/jest-dom'
import { QueryClientProvider } from '@tanstack/react-query'
import ConversationHistoryComponent from '../../../../components/widgets/ConversationHistoryWidget/ConversationHistoryComponent'
import { clearHistoryCache } from '../../../../components/widgets/ConversationHistoryWidget/historyCache'
import { AuthProvider } from '../../../../context/AuthContext'
import { useConversation } from '../../../../context/ConversationContext'
import { useMacEngine } from '../../../../hooks/useMacEngine'
import { installIdentityBridge, removeMacBridge } from '../../../../pages/SettingsPage/settingsTestUtils'
import { queryClient } from '../../../../queryClient'
import { getCustomerConversations, getPinnedConversations, getProjects } from '../../../../services/conversationHistoryService'
import { HostIdentity, LOCAL_IDENTITY } from '../../../../utils/macBridge'
import { mockOnboardResponse } from '../../../fixtures/customerProfile'

const mockAuth0 = { isAuthenticated: false, isLoading: false, user: undefined, loginWithRedirect: () => undefined, logout: () => undefined, getAccessTokenSilently: () => undefined }
jest.mock('@auth0/auth0-react', () => ({ Auth0Provider: ({ children }: { children: React.ReactNode }) => children, useAuth0: () => mockAuth0 }))
const mockOnboard = jest.fn()
jest.mock('../../../../services/onboardUserService', () => ({ onboardCustomer: (...args: unknown[]) => mockOnboard(...args) }))
jest.mock('../../../../services/instructionService', () => ({ getCustomerInstructions: jest.fn() }))
jest.mock('../../../../context/ConversationContext')
const mockToast = { showToast: () => 'toast', updateToast: () => undefined, dismissToast: () => undefined }
jest.mock('../../../../context/ToastContext', () => ({ useToast: () => mockToast }))
jest.mock('../../../../services/conversationHistoryService')
const mockNavigate = () => undefined
jest.mock('react-router', () => ({ useNavigate: () => mockNavigate, useParams: () => ({}), useLocation: () => ({ pathname: '/chat' }) }))

const ADA = { mode: 'signedIn', user: { id: 'cust-9', name: 'Ada', email: 'ada@example.com' } } as HostIdentity

const App = () => {
    useMacEngine()
    return <AuthProvider><ConversationHistoryComponent /></AuthProvider>
}

describe("the Mac app opened while its engine starts (UA-823): its own state and the page's", () => {
    afterEach(() => {
        removeMacBridge()
        queryClient.clear()
        clearHistoryCache()
        localStorage.clear()
        sessionStorage.clear()
    })

    test.each<[string, HostIdentity, string | null, boolean]>([
        ['This Mac, the first time', LOCAL_IDENTITY, null, false],
        ['This Mac, opened before', LOCAL_IDENTITY, 'local', false],
        ['an account, opened before, whose account call our API answers', ADA, 'cust-9', true],
        ['an account, the first time', ADA, null, true],
    ])('%s: the lists come once the engine is ready', async (_who, identity, remembered, cloudAnswers) => {
        if (remembered) localStorage.setItem('customerId', remembered)
        let up = false
        let say: (state: object) => void = () => undefined
        installIdentityBridge(identity, {
            folders: jest.fn(), exportDiagnostics: jest.fn(), engineState: () => Promise.resolve({ kind: 'starting' }),
            onEngine: (handler: (state: object) => void) => {
                const before = say
                say = state => { before(state); handler(state) }
                return () => undefined
            },
        } as never)
        const answer = async <T,>(value: T): Promise<T> => {
            if (!up) throw new Error('ENGINE_STARTING')
            return value
        }
        const account = { ...mockOnboardResponse, customerId: identity.mode === 'none' ? '' : identity.user.id }
        mockOnboard.mockImplementation(() => (cloudAnswers ? Promise.resolve(account) : answer(account)))
        ;(useConversation as jest.Mock).mockReturnValue({ conversationId: '', conversationTitle: null, pendingProjectId: null })
        ;(getCustomerConversations as jest.Mock).mockImplementation(() => answer({ conversations: [{ conversationId: 'c1', title: 'My chat', createdAt: null, updatedAt: null }], lastEvaluatedKey: null }))
        ;(getPinnedConversations as jest.Mock).mockImplementation(() => answer({ conversations: [{ conversationId: 'c2', title: 'My pinned chat', createdAt: null, updatedAt: null, pinnedAt: '2026-12-01T00:00:00Z' }] }))
        ;(getProjects as jest.Mock).mockImplementation(() => answer({ projects: [{ projectId: 'p1', name: 'My project', createdAt: null, updatedAt: null }] }))

        render(<QueryClientProvider client={queryClient}><App /></QueryClientProvider>)
        await waitFor(() => expect(mockOnboard).toHaveBeenCalled())
        await act(async () => { await new Promise(resolve => setTimeout(resolve, 100)) })
        expect(screen.queryByText('My chat')).not.toBeInTheDocument()

        up = true
        await act(async () => say({ kind: 'ready', version: '1.0.0' }))
        expect(await screen.findByText('My chat')).toBeInTheDocument()
        expect(await screen.findByText('My pinned chat')).toBeInTheDocument()
        expect(await screen.findByText('My project')).toBeInTheDocument()
    })
})
