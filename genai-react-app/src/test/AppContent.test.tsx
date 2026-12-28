import React from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'
import { MemoryRouter, useLocation } from 'react-router'
import '@testing-library/jest-dom'

// Mock all heavy providers and pages
jest.mock('../context/AuthContext', () => ({
    useAuth: jest.fn(),
    AuthProvider: ({ children }: any) => <>{children}</>,
}))
jest.mock('../context/AIContext', () => ({
    useAI: jest.fn(),
    AIProvider: ({ children }: any) => <>{children}</>,
}))
jest.mock('../context/ConversationContext', () => ({
    useConversation: jest.fn(),
    ConversationProvider: ({ children }: any) => <>{children}</>,
}))
jest.mock('../context/LayoutContext', () => ({
    useLayout: jest.fn(),
    LayoutProvider: ({ children }: any) => <>{children}</>,
}))
jest.mock('../context/ToastContext', () => ({
    useToast: jest.fn(() => ({ showToast: jest.fn() })),
    ToastProvider: ({ children }: any) => <>{children}</>,
    PageToasts: ({ children }: any) => <>{children}</>,
}))
jest.mock('../components/common/ServiceWorkerUpdateNotifier/ServiceWorkerUpdateNotifier', () => () => null)
jest.mock('../components/common/CodingAgentModelGuard/CodingAgentModelGuard', () => () => null)
jest.mock('../hooks/useResponsiveBreakpoints', () => ({ useResponsiveBreakpoints: jest.fn() }))
jest.mock('../components/sections/L1Menu/L1Menu', () => ({ L1Menu: () => <div data-testid="l1-menu" /> }))

jest.mock('../pages/ChatPage', () => () => <div data-testid="chat-page" />)
jest.mock('../pages/LandingPage/LandingPage', () => () => <div data-testid="landing-page" />)
jest.mock('../pages/SettingsPage/SettingsPage', () => () => <div data-testid="settings-page" />)
jest.mock('../pages/MemoryPage/MemoryPage', () => () => <div data-testid="memory-page" />)
jest.mock('../pages/PrivacyPolicyPage/PrivacyPolicyPage', () => () => <div data-testid="privacy-policy-page" />)
jest.mock('../components/AppFooter/AppFooter', () => () => <footer data-testid="app-footer" />)
jest.mock('../components/onboarding/OnboardingWizard', () => ({
    OnboardingWizard: ({ onDone }: any) => (
        <div data-testid="onboarding-wizard-mock">
            <button data-testid="onboarding-wizard-mock-done" onClick={() => onDone()} />
        </div>
    ),
}))

jest.mock('../components/onboarding/AiDataConsentScreen', () => ({
    AiDataConsentScreen: ({ onAgree, onDecline }: any) => (
        <div data-testid="ai-consent-mock">
            <button data-testid="ai-consent-mock-agree" onClick={() => onAgree()} />
            <button data-testid="ai-consent-mock-decline" onClick={() => onDecline()} />
        </div>
    ),
}))

const mockLoginWithRedirect = jest.fn()
jest.mock('@auth0/auth0-react', () => ({
    useAuth0: jest.fn(() => ({
        isAuthenticated: false,
        isLoading: false,
        loginWithRedirect: mockLoginWithRedirect,
    })),
}))

import { useAuth } from '../context/AuthContext'
import { useAuth0 } from '@auth0/auth0-react'
import { useLayout } from '../context/LayoutContext'
import { useToast } from '../context/ToastContext'
import { installMacBridge, removeMacBridge } from '../pages/SettingsPage/settingsTestUtils'
import { useResponsiveBreakpoints } from '../hooks/useResponsiveBreakpoints'
import AppContent from '../AppContent'
import { TAKEN_OVER_KEY } from '../utils/signOut'
import { withQueryClient } from './utils/queryWrapper'

const mockUseAuth = useAuth as jest.Mock
const mockUseAuth0 = useAuth0 as jest.Mock

const mockSetLeftSidebarExpanded = jest.fn()
const mockShowToast = jest.fn()

const LocationProbe = () => {
    const location = useLocation()
    return <div data-testid="location">{location.pathname} {JSON.stringify(location.state)}</div>
}

function renderAt(path: string | { pathname: string; state: object }) {
    return render(withQueryClient(
        <MemoryRouter initialEntries={[path]}>
            <AppContent />
            <LocationProbe />
        </MemoryRouter>
    ))
}

describe('AppContent', () => {
    beforeEach(() => {
        jest.clearAllMocks()
        mockUseAuth.mockReturnValue({ isLoading: false })
        ;(useLayout as jest.Mock).mockReturnValue({ setLeftSidebarExpanded: mockSetLeftSidebarExpanded })
        ;(useToast as jest.Mock).mockReturnValue({ showToast: mockShowToast, dismissToast: jest.fn() })
        ;(useResponsiveBreakpoints as jest.Mock).mockReturnValue({ isNarrow: false, isMobile: false })
        mockUseAuth0.mockReturnValue({
            isAuthenticated: false,
            isLoading: false,
            loginWithRedirect: mockLoginWithRedirect,
        })
    })

    test('renders nothing while auth is loading, leaving the boot splash in view', () => {
        mockUseAuth.mockReturnValue({ isLoading: true })
        const { container } = render(withQueryClient(
            <MemoryRouter>
                <AppContent />
            </MemoryRouter>
        ))
        expect(container).toBeEmptyDOMElement()
    })

    test.each([true, false])('a page opened in place of another person\'s says so until it is closed, signed in or not (%s)', (signedIn) => {
        mockUseAuth.mockReturnValue({ isLoading: false, isAuthenticated: signedIn, isSessionAuthenticated: signedIn, onboardingCompleted: true })
        sessionStorage.setItem(TAKEN_OVER_KEY, '1')
        renderAt('/')
        expect(mockShowToast.mock.calls).toEqual([[expect.stringContaining('Anything not sent or saved in it is gone.'), { sticky: true }]])
        expect(sessionStorage.getItem(TAKEN_OVER_KEY)).toBeNull()
    })

    describe('the root', () => {
        const MAC_APP = 'Mozilla/5.0 (Macintosh) GenflowlyDesktop/0.1.0 runner/abc'
        let userAgent: jest.SpyInstance | undefined
        afterEach(() => userAgent?.mockRestore())

        test('signed out is the landing page, which brings its own footer', () => {
            renderAt('/')
            expect(screen.getByTestId('landing-page')).toBeInTheDocument()
            expect(screen.queryByTestId('chat-page')).not.toBeInTheDocument()
            expect(screen.queryByTestId('app-footer')).not.toBeInTheDocument()
            expect(screen.getByTestId('location')).toHaveTextContent('/')
        })

        test('signed in goes to /chat', () => {
            mockUseAuth.mockReturnValue({ isLoading: false, isAuthenticated: true, isSessionAuthenticated: true, onboardingCompleted: true })
            renderAt('/')
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
            expect(screen.getByTestId('location')).toHaveTextContent('/chat')
        })

        test('the login session alone goes to /chat, so the landing page never flashes while /onboard is in flight', () => {
            mockUseAuth.mockReturnValue({ isLoading: false, isAuthenticated: false, isSessionAuthenticated: true, isOnboarding: true })
            renderAt('/')
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
        })

        test('the Mac app goes to /chat signed out, as before', () => {
            userAgent = jest.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(MAC_APP)
            renderAt('/')
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
            expect(screen.queryByTestId('landing-page')).not.toBeInTheDocument()
        })

        test('the Mac app goes to /chat signed in', () => {
            userAgent = jest.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(MAC_APP)
            mockUseAuth.mockReturnValue({ isLoading: false, isAuthenticated: true, isSessionAuthenticated: true, onboardingCompleted: true })
            renderAt('/')
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
            expect(screen.getByTestId('location')).toHaveTextContent('/chat')
        })
    })

    describe('an account switch in the Mac app (UA-846)', () => {
        const ACCOUNT = { isLoading: false, isAuthenticated: true, isSessionAuthenticated: true, onboardingCompleted: true, loginWithRedirect: mockLoginWithRedirect, isSwitchingAccount: false, hostIdentity: { mode: 'signedIn', user: { id: 'cust-2', name: 'Ben' } } }
        const app = (at: string) => withQueryClient(
            <MemoryRouter initialEntries={[at]}>
                <AppContent />
                <LocationProbe />
            </MemoryRouter>
        )

        test.each([['/chat/c-1', '/chat', 'chat-page'], ['/build/c-1', '/build', 'chat-page'], ['/memory/m-1', '/memory', 'memory-page'], ['/chat', '/chat', 'chat-page'], ['/settings/mac', '/settings/mac', 'settings-page']])(
            'takes everything of the account before off the page, then %s starts afresh at %s', async (at, then, page) => {
                mockUseAuth.mockReturnValue({ ...ACCOUNT, isAuthenticated: false, isSwitchingAccount: true })
                const { rerender } = render(app(at))
                for (const shown of ['chat-page', 'memory-page', 'settings-page']) expect(screen.queryByTestId(shown)).not.toBeInTheDocument()
                await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(new RegExp(`^${then} `)))
                mockUseAuth.mockReturnValue(ACCOUNT)
                rerender(app(at))
                expect(screen.getByTestId(page)).toBeInTheDocument()
            })
    })

    test('/chat renders ChatPage', () => {
        renderAt('/chat')
        expect(screen.getByTestId('chat-page')).toBeInTheDocument()
    })

    test('/privacy-policy opens signed out, and desktop pages have the footer', () => {
        renderAt('/privacy-policy')
        expect(screen.getByTestId('privacy-policy-page')).toBeInTheDocument()
        expect(screen.getByTestId('app-footer')).toBeInTheDocument()
        expect(mockLoginWithRedirect).not.toHaveBeenCalled()
    })

    test('/settings redirects to login when unauthenticated', async () => {
        mockUseAuth.mockReturnValue({ isLoading: false, isSessionAuthenticated: false, loginWithRedirect: mockLoginWithRedirect })
        renderAt('/settings')
        // ProtectedRoute calls loginWithRedirect for unauthenticated users
        await screen.findByText('Loading...').catch(() => {})
        expect(mockLoginWithRedirect).toHaveBeenCalledWith({
            appState: { returnTo: expect.any(String) }
        })
        expect(screen.queryByTestId('settings-page')).not.toBeInTheDocument()
    })

    test('/memory redirects to login when unauthenticated', async () => {
        mockUseAuth.mockReturnValue({ isLoading: false, isSessionAuthenticated: false, loginWithRedirect: mockLoginWithRedirect })
        renderAt('/memory')
        await screen.findByText('Loading...').catch(() => {})
        expect(mockLoginWithRedirect).toHaveBeenCalledWith({
            appState: { returnTo: expect.any(String) }
        })
        expect(screen.queryByTestId('memory-page')).not.toBeInTheDocument()
    })

    test('/settings renders SettingsPage when authenticated', () => {
        mockUseAuth.mockReturnValue({ isLoading: false, isAuthenticated: true, isSessionAuthenticated: true, onboardingCompleted: true, loginWithRedirect: mockLoginWithRedirect })
        renderAt('/settings')
        expect(screen.getByTestId('settings-page')).toBeInTheDocument()
    })

    test('/memory renders MemoryPage when authenticated', () => {
        mockUseAuth.mockReturnValue({ isLoading: false, isAuthenticated: true, isSessionAuthenticated: true, onboardingCompleted: true, loginWithRedirect: mockLoginWithRedirect })
        renderAt('/memory')
        expect(screen.getByTestId('memory-page')).toBeInTheDocument()
    })

    describe('Build', () => {
        const MAC_APP = 'Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36 GenflowlyDesktop/0.1.0 runner/7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f'
        let userAgent: jest.SpyInstance | undefined
        afterEach(() => userAgent?.mockRestore())

        test.each(['/build', '/build/abc'])('%s renders the page in the Mac app', (path) => {
            userAgent = jest.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(MAC_APP)
            renderAt(path)
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
            expect(screen.getByTestId('location')).toHaveTextContent(path)
        })

        test.each(['/build', '/build/abc'])('%s sends a browser to /chat', (path) => {
            renderAt(path)
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
            expect(screen.getByTestId('location')).toHaveTextContent(/^\/chat null$/)
        })

        test.each(['/build', '/build/abc'])('%s renders the page in a browser whose host announces an identity', (path) => {
            mockUseAuth.mockReturnValue({
                isLoading: false, isAuthenticated: true, isSessionAuthenticated: true, onboardingCompleted: true,
                hostIdentity: { mode: 'local', user: { id: 'local', name: 'This Mac' } },
            })
            renderAt(path)
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
            expect(screen.getByTestId('location')).toHaveTextContent(path)
        })
    })

    describe('under a host identity', () => {
        const MAC_APP = 'Mozilla/5.0 (Macintosh) GenflowlyDesktop/0.1.0 runner/abc'
        let userAgent: jest.SpyInstance | undefined
        afterEach(() => userAgent?.mockRestore())
        const identity = (mode: string) => ({ mode, user: { id: 'u1', name: 'Someone' } })

        test('signedIn: the root is the chat, never the landing page, while /onboard is still out', () => {
            mockUseAuth.mockReturnValue({
                isLoading: false, isAuthenticated: false, isSessionAuthenticated: true, isOnboarding: true,
                hostIdentity: identity('signedIn'),
            })
            renderAt('/')
            expect(screen.queryByTestId('landing-page')).not.toBeInTheDocument()
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
            expect(screen.getByTestId('location')).toHaveTextContent(/^\/chat/)
        })

        test.each(['local', 'cached'])('%s: the root is the chat too: Chat runs on this Mac (I-9 rule 39)', (mode) => {
            mockUseAuth.mockReturnValue({
                isLoading: false, isAuthenticated: true, isSessionAuthenticated: true, onboardingCompleted: true,
                hostIdentity: identity(mode),
            })
            renderAt('/')
            expect(screen.queryByTestId('landing-page')).not.toBeInTheDocument()
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
            expect(screen.getByTestId('location')).toHaveTextContent(/^\/chat null$/)
        })

        test('the Mac app as this Mac starts on Chat, and a narrow window asks for no L2 Menu', () => {
            userAgent = jest.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(MAC_APP)
            ;(useResponsiveBreakpoints as jest.Mock).mockReturnValue({ isNarrow: true, isMobile: true })
            mockUseAuth.mockReturnValue({
                isLoading: false, isAuthenticated: true, isSessionAuthenticated: true, onboardingCompleted: true,
                hostIdentity: identity('local'),
            })
            renderAt('/')
            expect(screen.getByTestId('location')).toHaveTextContent(/^\/chat null$/)
        })

        test('the Mac app signed in through the host keeps starting on Chat', () => {
            userAgent = jest.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(MAC_APP)
            mockUseAuth.mockReturnValue({
                isLoading: false, isAuthenticated: true, isSessionAuthenticated: true, onboardingCompleted: true,
                hostIdentity: identity('signedIn'),
            })
            renderAt('/')
            expect(screen.getByTestId('location')).toHaveTextContent(/^\/chat/)
        })

        test('a reload on a Build conversation stays there', () => {
            mockUseAuth.mockReturnValue({
                isLoading: false, isAuthenticated: true, isSessionAuthenticated: true, onboardingCompleted: true,
                hostIdentity: identity('local'),
            })
            renderAt('/build/c-7')
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
            expect(screen.getByTestId('location')).toHaveTextContent(/^\/build\/c-7/)
        })
    })

    test('/chat/:conversationId renders ChatPage when unauthenticated', () => {
        renderAt('/chat/some-id')
        expect(screen.getByTestId('chat-page')).toBeInTheDocument()
    })

    test('/chat/:conversationId renders ChatPage when authenticated', () => {
        mockUseAuth0.mockReturnValue({
            isAuthenticated: true,
            isLoading: false,
            loginWithRedirect: mockLoginWithRedirect,
        })
        renderAt('/chat/some-id')
        expect(screen.getByTestId('chat-page')).toBeInTheDocument()
    })

    test('shows the onboarding wizard instead of routes when onboardingCompleted is false', () => {
        mockUseAuth.mockReturnValue({
            isLoading: false,
            isAuthenticated: true,
            isOnboarding: false,
            onboardingCompleted: false,
            completeOnboarding: jest.fn(),
        })
        renderAt('/chat')
        expect(screen.getByTestId('onboarding-wizard-mock')).toBeInTheDocument()
        expect(screen.queryByTestId('chat-page')).not.toBeInTheDocument()
    })

    test('does not show the onboarding wizard while the /onboard sync is still in flight', () => {
        mockUseAuth.mockReturnValue({
            isLoading: false,
            isAuthenticated: true,
            isOnboarding: true,
            onboardingCompleted: false,
            completeOnboarding: jest.fn(),
        })
        renderAt('/chat')
        expect(screen.queryByTestId('onboarding-wizard-mock')).not.toBeInTheDocument()
        expect(screen.getByTestId('chat-page')).toBeInTheDocument()
    })

    test('does not show the onboarding wizard once onboarding is completed', () => {
        mockUseAuth.mockReturnValue({
            isLoading: false,
            isAuthenticated: true,
            isOnboarding: false,
            onboardingCompleted: true,
            completeOnboarding: jest.fn(),
        })
        renderAt('/chat')
        expect(screen.queryByTestId('onboarding-wizard-mock')).not.toBeInTheDocument()
        expect(screen.getByTestId('chat-page')).toBeInTheDocument()
    })

    describe('AI data consent gate', () => {
        const signedIn = (overrides: object) => mockUseAuth.mockReturnValue({
            isLoading: false,
            isAuthenticated: true,
            isSessionAuthenticated: true,
            isOnboarding: false,
            onboardingCompleted: true,
            aiDataConsentRequired: true,
            acceptAiDataConsent: jest.fn(),
            logout: jest.fn(),
            ...overrides,
        })

        it('covers the whole app until the customer agrees', () => {
            signedIn({})
            renderAt('/chat')
            expect(screen.getByTestId('ai-consent-mock')).toBeInTheDocument()
            expect(screen.queryByTestId('chat-page')).not.toBeInTheDocument()
        })

        it('comes before the setup wizard for a new account', () => {
            signedIn({ onboardingCompleted: false })
            renderAt('/chat')
            expect(screen.getByTestId('ai-consent-mock')).toBeInTheDocument()
            expect(screen.queryByTestId('onboarding-wizard-mock')).not.toBeInTheDocument()
        })

        it('waits for /onboard before asking', () => {
            signedIn({ isOnboarding: true })
            renderAt('/chat')
            expect(screen.queryByTestId('ai-consent-mock')).not.toBeInTheDocument()
        })

        it('is gone once the customer has agreed', () => {
            signedIn({ aiDataConsentRequired: false })
            renderAt('/chat')
            expect(screen.queryByTestId('ai-consent-mock')).not.toBeInTheDocument()
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
        })

        it('leaves the privacy policy readable, for both gates', () => {
            signedIn({ onboardingCompleted: false })
            renderAt('/privacy-policy')
            expect(screen.getByTestId('privacy-policy-page')).toBeInTheDocument()
            expect(screen.queryByTestId('ai-consent-mock')).not.toBeInTheDocument()
            expect(screen.queryByTestId('onboarding-wizard-mock')).not.toBeInTheDocument()
        })

        it('agrees through the auth context', () => {
            const acceptAiDataConsent = jest.fn()
            signedIn({ acceptAiDataConsent })
            renderAt('/chat')
            fireEvent.click(screen.getByTestId('ai-consent-mock-agree'))
            expect(acceptAiDataConsent).toHaveBeenCalledTimes(1)
        })

        it('declining signs out', () => {
            const logout = jest.fn()
            signedIn({ logout })
            renderAt('/chat')
            fireEvent.click(screen.getByTestId('ai-consent-mock-decline'))
            expect(logout).toHaveBeenCalledWith({ returnTo: window.location.origin })
        })
    })

    describe('below isNarrow', () => {
        beforeEach(() => {
            ;(useResponsiveBreakpoints as jest.Mock).mockReturnValue({ isNarrow: true, isMobile: true })
        })

        const signedIn = {
            isLoading: false,
            isAuthenticated: true,
            isSessionAuthenticated: true,
            isOnboarding: false,
            onboardingCompleted: true,
            completeOnboarding: jest.fn(),
        }

        test('/ signed out is the landing page, with no L1 Menu over it', () => {
            renderAt('/')
            expect(screen.getByTestId('landing-page')).toBeInTheDocument()
            expect(screen.queryByTestId('l1-menu')).not.toBeInTheDocument()
            expect(screen.queryByTestId('chat-page')).not.toBeInTheDocument()
        })

        test('/ signed in lands on the Chat L2 Menu', () => {
            mockUseAuth.mockReturnValue(signedIn)
            renderAt('/')
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
            expect(screen.getByTestId('location')).toHaveTextContent('/chat {"openMobileMenu":true}')
        })

        test('the Mac app at / goes to the chat without the L2 Menu request, and a narrow window never bounces back', () => {
            const userAgent = jest.spyOn(window.navigator, 'userAgent', 'get')
                .mockReturnValue('Mozilla/5.0 (Macintosh) GenflowlyDesktop/0.1.0 runner/abc')
            try {
                renderAt('/')
                expect(screen.getByTestId('chat-page')).toBeInTheDocument()
                expect(screen.getByTestId('location')).toHaveTextContent('/chat null')
            } finally {
                userAgent.mockRestore()
            }
        })

        test('phones have no footer; the policy is in the Settings menu instead', () => {
            renderAt('/privacy-policy')
            expect(screen.getByTestId('privacy-policy-page')).toBeInTheDocument()
            expect(screen.queryByTestId('app-footer')).not.toBeInTheDocument()
        })

        test('signed out on a bare /chat lands on the landing page', () => {
            renderAt('/chat')
            expect(screen.getByTestId('landing-page')).toBeInTheDocument()
            expect(screen.queryByTestId('l1-menu')).not.toBeInTheDocument()
            expect(screen.getByTestId('location')).toHaveTextContent('/')
        })

        test('signed out on a shared conversation link stays on it', () => {
            renderAt('/chat/some-id')
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
            expect(screen.queryByTestId('l1-menu')).not.toBeInTheDocument()
        })

        test('signed in on a bare /chat stays on it', () => {
            mockUseAuth.mockReturnValue(signedIn)
            renderAt('/chat')
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
        })

        test('the login session alone is enough to stay on /chat while /onboard is in flight', () => {
            mockUseAuth.mockReturnValue({ ...signedIn, isAuthenticated: false, isOnboarding: true })
            renderAt('/chat')
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
        })

        test('the appMenu state shows the L1 Menu over the page, which stays mounted', () => {
            mockUseAuth.mockReturnValue(signedIn)
            renderAt({ pathname: '/chat/some-id', state: { appMenu: true } })
            expect(screen.getByTestId('l1-menu')).toBeInTheDocument()
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
        })

        test('an L2 Menu request opens it and leaves history clean', async () => {
            mockUseAuth.mockReturnValue(signedIn)
            renderAt({ pathname: '/chat', state: { openMobileMenu: true } })

            expect(mockSetLeftSidebarExpanded).toHaveBeenCalledWith(true)
            await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/chat null'))
        })

        test('an L2 Menu request waits out the /onboard sync, since the wizard may follow', () => {
            mockUseAuth.mockReturnValue({ ...signedIn, isOnboarding: true })
            renderAt({ pathname: '/chat', state: { openMobileMenu: true } })

            expect(mockSetLeftSidebarExpanded).toHaveBeenCalledWith(true)
            expect(screen.getByTestId('location')).toHaveTextContent('{"openMobileMenu":true}')
        })

        test('an L2 Menu request survives the wizard', () => {
            mockUseAuth.mockReturnValue({ ...signedIn, onboardingCompleted: false })
            renderAt({ pathname: '/chat', state: { openMobileMenu: true } })

            expect(screen.getByTestId('onboarding-wizard-mock')).toBeInTheDocument()
            expect(screen.getByTestId('location')).toHaveTextContent('{"openMobileMenu":true}')
        })

        test('finishing the wizard lands on the Chat L2 Menu, wherever it started', async () => {
            const completeOnboarding = jest.fn().mockResolvedValue(undefined)
            mockUseAuth.mockReturnValue({ ...signedIn, onboardingCompleted: false, completeOnboarding })
            renderAt('/')

            fireEvent.click(screen.getByTestId('onboarding-wizard-mock-done'))

            await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/chat {"openMobileMenu":true}'))
            expect(completeOnboarding).toHaveBeenCalledTimes(1)
        })
    })

    test('finishing the wizard on desktop stays where it is', async () => {
        const completeOnboarding = jest.fn().mockResolvedValue(undefined)
        mockUseAuth.mockReturnValue({
            isLoading: false,
            isAuthenticated: true,
            isOnboarding: false,
            onboardingCompleted: false,
            completeOnboarding,
        })
        renderAt('/memory')

        fireEvent.click(screen.getByTestId('onboarding-wizard-mock-done'))

        await waitFor(() => expect(completeOnboarding).toHaveBeenCalled())
        expect(screen.getByTestId('location')).toHaveTextContent('/memory null')
    })

    describe("the Mac app's update toast", () => {
        const available = { kind: 'available', currentVersion: '0.1.0', version: '0.2.0', notes: '', dismissed: false }
        const flush = () => act(async () => {})
        afterEach(removeMacBridge)

        test('shows when signed out, over the chat the Mac app keeps', async () => {
            installMacBridge({ updateState: jest.fn().mockResolvedValue(available), onUpdate: jest.fn(() => jest.fn()), updateAction: jest.fn() })
            renderAt('/chat')

            await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith(
                'Unbiase Code 0.2.0 is available.',
                expect.objectContaining({ sticky: true })
            ))
            expect(screen.getByTestId('chat-page')).toBeInTheDocument()
        })

        test('shows for a signed-in person too', async () => {
            mockUseAuth.mockReturnValue({ isLoading: false, isAuthenticated: true, isOnboarding: false, onboardingCompleted: true })
            installMacBridge({ updateState: jest.fn().mockResolvedValue(available), onUpdate: jest.fn(() => jest.fn()), updateAction: jest.fn() })
            renderAt('/chat')

            await waitFor(() => expect(mockShowToast).toHaveBeenCalledTimes(1))
        })

        test('shows nothing in a browser', async () => {
            renderAt('/chat')
            await flush()
            expect(mockShowToast).not.toHaveBeenCalled()
        })

        test('shows nothing in a Mac app too old to update itself', async () => {
            installMacBridge()
            renderAt('/chat')
            await flush()
            expect(mockShowToast).not.toHaveBeenCalled()
        })
    })

    test('the appMenu state is ignored on desktop', () => {
        renderAt({ pathname: '/chat', state: { appMenu: true } })
        expect(screen.queryByTestId('l1-menu')).not.toBeInTheDocument()
    })
})
