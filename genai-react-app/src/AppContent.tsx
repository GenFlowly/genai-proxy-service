import React, { useEffect } from 'react'
import { Route, Navigate, useLocation, useNavigate } from 'react-router'
import { useAuth } from './context/AuthContext'
import { useDefaultsPrefetch } from './hooks/useDefaultsPrefetch'
import { useTapOutsideEndsEditing } from './hooks/useTapOutsideEndsEditing'
import { useResponsiveBreakpoints } from './hooks/useResponsiveBreakpoints'
import { useDocumentTitle } from './hooks/useDocumentTitle'
import { useMacAppUpdates } from './hooks/useMacAppUpdates'
import { useMacNotices } from './hooks/useMacNotices'
import { useMacEngine } from './hooks/useMacEngine'
import { OPEN_L2_MENU_STATE } from './hooks/useAppMenu'
import { spacePath } from './hooks/useSpace'
import { isDesktopApp } from './utils/desktopApp'
import { HostIdentity, hostToken, isHostIdentity } from './utils/macBridge'
import ChatPage from './pages/ChatPage'
import LandingPage from './pages/LandingPage/LandingPage'
import SettingsPage from './pages/SettingsPage/SettingsPage'
import MemoryPage from './pages/MemoryPage/MemoryPage'
import MemoryDetailPage from './pages/MemoryPage/MemoryDetailPage'
import MemoryEditPage from './pages/MemoryPage/MemoryEditPage'
import MemoryHistoryPage from './pages/MemoryPage/MemoryHistoryPage'
import MemoryUsedInPage from './pages/MemoryPage/MemoryUsedInPage'
import MemoryInferencePage from './pages/MemoryPage/MemoryInferencePage'
import NewMemoryPage from './pages/MemoryPage/NewMemoryPage'
import AgentsPage from './pages/AgentsPage/AgentsPage'
import GraphAgentEditorPage from './pages/AgentsPage/GraphAgentEditorPage/GraphAgentEditorPage'
import AgentHistoryPage from './pages/AgentsPage/AgentHistoryPage'
import InstructionsPage, { InstructionEditRedirect } from './pages/InstructionsPage/InstructionsPage'
import ContentRulesPage from './pages/ContentRulesPage/ContentRulesPage'
import PrivacyPolicyPage from './pages/PrivacyPolicyPage/PrivacyPolicyPage'
import SupportPage from './pages/SupportPage/SupportPage'
import ConversationHistoryPage from './components/widgets/ConversationHistoryWidget/ConversationHistoryPage'
import { ProtectedRoute } from './components/auth/ProtectedRoute'
import { DesktopOnlyRoute } from './components/auth/DesktopOnlyRoute'
import { OnboardingWizard } from './components/onboarding/OnboardingWizard'
import { AiDataConsentScreen } from './components/onboarding/AiDataConsentScreen'
import { AppMenuOverlay } from './components/sections/L1Menu/AppMenuOverlay'
import AppFooter from './components/AppFooter/AppFooter'
import ServiceWorkerUpdateNotifier from './components/common/ServiceWorkerUpdateNotifier/ServiceWorkerUpdateNotifier'
import CodingAgentModelGuard from './components/common/CodingAgentModelGuard/CodingAgentModelGuard'
import { HostRefusalNotice } from './components/common/HostRefusalNotice/HostRefusalNotice'
import { TakenOverNotice } from './components/common/TakenOverNotice/TakenOverNotice'
import { ConnectivityNotice } from './components/common/ConnectivityNotice/ConnectivityNotice'

import { AIProvider } from './context/AIContext'
import { ConversationProvider } from './context/ConversationContext'
import { EdgeSwipeProvider } from './context/EdgeSwipeContext'
import { LayoutProvider } from './context/LayoutContext'
import { PageToasts, ToastProvider } from './context/ToastContext'
import { SentryRoutes } from './observability/SentryRoutes'

/**
 * The site's root. Signed out it is the landing page; signed in (the Auth0 session is enough, so
 * the landing page never flashes while /onboard is in flight) it is the chat, with the L2 Menu
 * open on phones. The Mac app starts here and finishes its sign-in here, and keeps going to the
 * chat whatever its identity, This Mac too: its window is never a marketing page.
 */
function HomeRoute(): React.ReactElement {
    const { isNarrow } = useResponsiveBreakpoints()
    const { isSessionAuthenticated, hostIdentity } = useAuth()
    useDocumentTitle([])
    if (isHostIdentity(hostIdentity)) return <Navigate to={spacePath('chat')} replace />
    if (isDesktopApp(navigator.userAgent)) return <Navigate to={spacePath('chat')} replace />
    if (isSessionAuthenticated) {
        return <Navigate to={spacePath('chat')} replace state={isNarrow ? OPEN_L2_MENU_STATE : undefined} />
    }
    return <LandingPage />
}

/** The Mac app's update toasts, for everyone in it, signed in or not. */
function MacAppUpdates(): null {
    useMacAppUpdates()
    useMacEngine()
    return null
}

/** Whose toasts a page's are (PageToasts). */
const accountOf = (identity: HostIdentity | null) => isHostIdentity(identity) ? hostToken(identity.user.id) : ''

function MacNotices(): null {
    useMacNotices()
    return null
}

/** What the app has to tell, over whichever screen stands. It is for the account on the page: with it, it goes. */
function AccountNotices(): React.ReactElement {
    const account = accountOf(useAuth().hostIdentity)
    return <PageToasts key={account} account={account}><HostRefusalNotice /><MacNotices /></PageToasts>
}

/**
 * Signed out on a phone, an empty chat has nothing to offer: the root is the landing page. Not
 * in the Mac app, whose root comes straight back here however narrow its window is.
 */
function NewChatRoute(): React.ReactElement {
    const { isNarrow } = useResponsiveBreakpoints()
    const { isSessionAuthenticated } = useAuth()
    const toLanding = isNarrow && !isSessionAuthenticated && !isDesktopApp(navigator.userAgent)
    return toLanding ? <Navigate to="/" replace /> : <ChatPage />
}

/** The pages whose addresses name something of an account. */
const ACCOUNT_PAGES = ['chat', 'build', 'memory', 'agents', 'instructions']

/**
 * The toasts stand around everything the app shows: the consent screen and the wizard take the place of the pages, and
 * what became of a sign-out is said over them too.
 */
export default function AppContent(): React.ReactElement {
    return <ToastProvider><AccountNotices /><Screens /></ToastProvider>
}

function Screens(): React.ReactElement | null {
    const {
        isLoading, isOnboarding, isAuthenticated, onboardingCompleted, completeOnboarding,
        aiDataConsentRequired, acceptAiDataConsent, logout, hostIdentity, isSwitchingAccount,
    } = useAuth()
    const onThisMac = isHostIdentity(hostIdentity)
    const { isNarrow } = useResponsiveBreakpoints()
    const navigate = useNavigate()
    const { pathname } = useLocation()
    useDefaultsPrefetch()
    useTapOutsideEndsEditing()

    // What was open is the account's before: its page starts afresh. Settings, where a person signs in and out, stays.
    useEffect(() => {
        const [, page, item] = pathname.split('/')
        if (isSwitchingAccount && item && ACCOUNT_PAGES.includes(page)) navigate(`/${page}`, { replace: true })
    }, [isSwitchingAccount, pathname, navigate])

    // The boot splash (public/index.html) covers this until SplashScreenDismisser lifts it.
    if (isLoading) return null

    // The consent screen opens the policy in a new tab of this same session,
    // so the gates below mustn't cover the page it links to.
    const isReadingPolicy = pathname === '/privacy-policy' || pathname === '/content-rules'

    // Before the wizard, whose key checks are the first calls to a provider.
    if (isAuthenticated && !isOnboarding && aiDataConsentRequired && !isReadingPolicy) {
        return (
            <AiDataConsentScreen
                onAgree={acceptAiDataConsent}
                onDecline={hostIdentity?.mode === 'local' ? undefined : () => logout({ returnTo: window.location.origin })}
                onThisMac={onThisMac}
            />
        )
    }

    // isAuthenticated here is the strict flag (Auth0 session + /onboard success);
    // isOnboarding means the /onboard sync call itself is still in flight — wait
    // for it so the wizard isn't flashed for an account that's already done.
    if (isAuthenticated && !isOnboarding && onboardingCompleted === false && !isReadingPolicy) {
        const finishOnboarding = async () => {
            await completeOnboarding()
            if (isNarrow) navigate(spacePath('chat'), { state: OPEN_L2_MENU_STATE })
        }
        return <OnboardingWizard onDone={finishOnboarding} onThisMac={onThisMac} />
    }

    return (
        <LayoutProvider>
            <PageToasts account="">
                <ServiceWorkerUpdateNotifier />
                <MacAppUpdates />
                <TakenOverNotice />
                <ConnectivityNotice />
                {!isSwitchingAccount && <PageToasts account={accountOf(hostIdentity)}><AIProvider>
                    <CodingAgentModelGuard />
                    <ConversationProvider>
                        <EdgeSwipeProvider>
                            <SentryRoutes>
                                <Route path="/" element={<HomeRoute />} />
                                <Route path="/chat">
                                    <Route index element={<NewChatRoute />} />
                                    <Route path=":conversationId" element={<ChatPage />} />
                                </Route>
                                <Route path="/build" element={<DesktopOnlyRoute />}>
                                    <Route index element={<NewChatRoute />} />
                                    <Route path=":conversationId" element={<ChatPage />} />
                                </Route>
                                <Route path="/settings/*" element={<ProtectedRoute><SettingsPage /></ProtectedRoute>} />
                                <Route path="/history" element={<ProtectedRoute><ConversationHistoryPage /></ProtectedRoute>} />
                                <Route path="/memory" element={<ProtectedRoute><MemoryPage /></ProtectedRoute>} />
                                <Route path="/memory/new" element={<ProtectedRoute><NewMemoryPage /></ProtectedRoute>} />
                                <Route path="/memory/:memoryId" element={<ProtectedRoute><MemoryDetailPage /></ProtectedRoute>} />
                                <Route path="/memory/:memoryId/edit" element={<ProtectedRoute><MemoryEditPage /></ProtectedRoute>} />
                                <Route path="/memory/:memoryId/history" element={<ProtectedRoute><MemoryHistoryPage /></ProtectedRoute>} />
                                <Route path="/memory/:memoryId/usage" element={<ProtectedRoute><MemoryUsedInPage /></ProtectedRoute>} />
                                <Route path="/memory/:memoryId/inference/:runId" element={<ProtectedRoute><MemoryInferencePage /></ProtectedRoute>} />
                                <Route path="/agents" element={<ProtectedRoute><AgentsPage /></ProtectedRoute>} />
                                <Route path="/agents/new" element={<ProtectedRoute><GraphAgentEditorPage /></ProtectedRoute>} />
                                <Route path="/agents/:graphId" element={<ProtectedRoute><GraphAgentEditorPage /></ProtectedRoute>} />
                                <Route path="/agents/:graphId/history" element={<ProtectedRoute><AgentHistoryPage /></ProtectedRoute>} />
                                <Route path="/instructions" element={<InstructionsPage view="root" />} />
                                <Route path="/instructions/new" element={<InstructionsPage view="new" />} />
                                <Route path="/instructions/parts" element={<InstructionsPage view="parts" />} />
                                <Route path="/instructions/parts/library" element={<InstructionsPage view="library" />} />
                                <Route path="/instructions/parts/new" element={<InstructionsPage view="newPart" />} />
                                <Route path="/instructions/parts/:partId" element={<InstructionsPage view="part" />} />
                                <Route path="/instructions/parts/:partId/history" element={<InstructionsPage view="partHistory" />} />
                                <Route path="/instructions/:instructionId" element={<InstructionsPage view="sheet" />} />
                                <Route path="/instructions/:instructionId/edit" element={<InstructionEditRedirect />} />
                                <Route path="/instructions/:instructionId/history" element={<InstructionsPage view="history" />} />
                                <Route path="/instructions/:instructionId/usage" element={<InstructionsPage view="usage" />} />
                                <Route path="/privacy-policy" element={<PrivacyPolicyPage />} />
                                <Route path="/support" element={<SupportPage />} />
                                <Route path="/content-rules" element={<ContentRulesPage />} />
                                <Route path="/blocked-users" element={<Navigate to="/settings/profile/blocked" replace />} />
                            </SentryRoutes>
                            <AppMenuOverlay />
                        </EdgeSwipeProvider>
                        {!isNarrow && pathname !== '/' && <AppFooter />}
                    </ConversationProvider>
                </AIProvider></PageToasts>}
            </PageToasts>
        </LayoutProvider>
    )
}
