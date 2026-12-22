import React from 'react'
import { act, render, screen, waitFor } from '@testing-library/react'
import { BrowserRouter, Route, Routes, useLocation } from 'react-router'
import LandingPage from '../../pages/LandingPage'
import { ConversationProvider, useConversation } from '../../context/ConversationContext'
import { installAgentDataBridge, removeMacBridge } from '../../pages/SettingsPage/settingsTestUtils'

jest.mock('../../components/navbar/Navbar', () => () => <div data-testid="navbar">Navbar</div>)
jest.mock('../../components/sections/ChatSidebar/ChatSidebar', () => () => <div data-testid="chat-sidebar">ChatSidebar</div>)
jest.mock('../../components/sections/AiSettingsDock/AiSettingsDock', () => () => <div data-testid="ai-settings-dock">AiSettingsDock</div>)
jest.mock('../../components/widgets/ConversationHeader/ConversationHeader', () => () => <div data-testid="conversation-header">ConversationHeader</div>)
jest.mock('../../config/PageWidgetConfig', () => ({
    getPageConfig: () => ({ pageId: 'CHAT_PAGE', centerSection: ['CENTER'] }),
    getPageIdFromPath: jest.fn(),
}))

// The composer's place: what the draft block holds is what the library's editor shows
jest.mock('../../components/sections/CenterSection/CenterSection', () => () => {
    const { conversationBlockList } = jest.requireActual('../../context/ConversationContext').useConversation()
    const draft = conversationBlockList[conversationBlockList.length - 1]
    return (
        <div data-testid="center-section">
            <div data-testid="draft-prompt">{draft.prompt}</div>
            <div data-testid="draft-status">{draft.status}:{String(draft.isLoading)}:{draft.responseMessages.length}</div>
        </div>
    )
})

jest.mock('../../context/AuthContext', () => ({
    useAuth: () => ({
        isAuthenticated: true,
        isSessionAuthenticated: true,
        customerId: 'user-1',
        getAccessTokenSilently: jest.fn().mockResolvedValue('token'),
    }),
}))
jest.mock('../../context/AIContext', () => ({
    useAI: () => ({
        config: [{ aiVendor: 'OPENAI', model: 'gpt-4' }],
        setSupplementalText: jest.fn(),
        customerInstructions: [],
    }),
}))
jest.mock('../../context/LayoutContext', () => ({
    useLayout: () => ({
        setLeftSidebarExpanded: jest.fn(),
        setRightSidebarExpanded: jest.fn(),
        setLeftSidebarMinimized: jest.fn(),
        setHistoryWidgetExpanded: jest.fn(),
    }),
}))
jest.mock('../../context/ToastContext', () => ({
    useToast: () => ({ showToast: jest.fn() }),
}))
jest.mock('../../services/conversationService', () => ({
    getConversation: jest.fn(),
}))

function LocationProbe(): React.ReactElement {
    const location = useLocation()
    return <div data-testid="location">{location.pathname}{location.search}</div>
}

function ConversationProbe(): React.ReactElement {
    const { conversationId } = useConversation()
    return <div data-testid="conversation-id">{conversationId || '(new)'}</div>
}

/** The web app as the Mac app's window shows it: the real router over the real conversation state. */
const renderApp = (url: string) => {
    window.history.replaceState({}, '', url)
    return render(
        <BrowserRouter>
            <ConversationProvider>
                <LocationProbe />
                <ConversationProbe />
                <Routes>
                    <Route path="/chat" element={<LandingPage />} />
                    <Route path="/build" element={<LandingPage />} />
                    <Route path="/build/:conversationId" element={<LandingPage />} />
                </Routes>
            </ConversationProvider>
        </BrowserRouter>
    )
}

/** The Mac app changes the page in place: pushState, then popstate for the router. */
const openInPlace = (url: string) => act(() => {
    window.history.pushState({}, '', url)
    window.dispatchEvent(new PopStateEvent('popstate'))
})

describe('the Build page picks up a handoff from the Mac app', () => {
    const fetchMock = jest.fn()

    beforeEach(() => {
        jest.clearAllMocks()
        localStorage.clear()
        sessionStorage.clear()
        global.fetch = fetchMock as unknown as typeof fetch
    })

    afterEach(() => {
        removeMacBridge()
        window.history.replaceState({}, '', '/')
    })

    test('the handoff goes into the composer, unsent, and the token leaves the address', async () => {
        const bridge = installAgentDataBridge({ takeHandoff: jest.fn().mockResolvedValue('Continuing a Claude Code conversation.\n\nPick up from here.') })
        renderApp('/build?handoff=t1')

        await waitFor(() => expect(screen.getByTestId('draft-prompt')).toHaveTextContent('Continuing a Claude Code conversation.'))
        expect(bridge.takeHandoff).toHaveBeenCalledTimes(1)
        expect(bridge.takeHandoff).toHaveBeenCalledWith('t1')
        expect(screen.getByTestId('draft-status')).toHaveTextContent('draft:false:0')
        expect(screen.getByTestId('conversation-id')).toHaveTextContent('(new)')
        expect(fetchMock).not.toHaveBeenCalled()
        expect(screen.getByTestId('location')).toHaveTextContent(/^\/build$/)
        expect(window.location.pathname + window.location.search).toBe('/build')
    })

    test('other parameters stay', async () => {
        installAgentDataBridge({ takeHandoff: jest.fn().mockResolvedValue('Hello') })
        renderApp('/build?from=menu&handoff=t1')

        await waitFor(() => expect(screen.getByTestId('draft-prompt')).toHaveTextContent('Hello'))
        expect(screen.getByTestId('location')).toHaveTextContent('/build?from=menu')
    })

    test('outside the Mac app nothing happens', async () => {
        renderApp('/build?handoff=t1')

        expect(screen.getByTestId('center-section')).toBeInTheDocument()
        await act(async () => { await Promise.resolve() })
        expect(screen.getByTestId('draft-prompt')).toHaveTextContent('')
        expect(screen.getByTestId('location')).toHaveTextContent('/build?handoff=t1')
    })

    test('a Mac app without the handoff is left alone', async () => {
        installAgentDataBridge({ takeHandoff: undefined })
        renderApp('/build?handoff=t1')

        await act(async () => { await Promise.resolve() })
        expect(screen.getByTestId('draft-prompt')).toHaveTextContent('')
        expect(screen.getByTestId('location')).toHaveTextContent('/build?handoff=t1')
    })

    test('a token already taken fills nothing, and coming back with it asks nothing more', async () => {
        const bridge = installAgentDataBridge({ takeHandoff: jest.fn().mockResolvedValue(null) })
        renderApp('/build?handoff=t1')

        await waitFor(() => expect(bridge.takeHandoff).toHaveBeenCalledWith('t1'))
        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/build$/))
        expect(screen.getByTestId('draft-prompt')).toHaveTextContent('')

        openInPlace('/build?handoff=t1')

        await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent(/^\/build$/))
        expect(bridge.takeHandoff).toHaveBeenCalledTimes(1)
        expect(screen.getByTestId('draft-prompt')).toHaveTextContent('')
    })

    test('a Build page already open picks up the handoff the Mac app pushes into it', async () => {
        const bridge = installAgentDataBridge({ takeHandoff: jest.fn().mockResolvedValue('Pick up from here.') })
        renderApp('/build')
        await act(async () => { await Promise.resolve() })
        expect(bridge.takeHandoff).not.toHaveBeenCalled()

        openInPlace('/build?handoff=t2')

        await waitFor(() => expect(screen.getByTestId('draft-prompt')).toHaveTextContent('Pick up from here.'))
        expect(bridge.takeHandoff).toHaveBeenCalledWith('t2')
        expect(screen.getByTestId('location')).toHaveTextContent(/^\/build$/)
        expect(fetchMock).not.toHaveBeenCalled()
    })

    test('a handoff token on Chat is not Build\'s', async () => {
        const bridge = installAgentDataBridge({ takeHandoff: jest.fn().mockResolvedValue('Hello') })
        renderApp('/chat?handoff=t1')

        await act(async () => { await Promise.resolve() })
        expect(bridge.takeHandoff).not.toHaveBeenCalled()
        expect(screen.getByTestId('draft-prompt')).toHaveTextContent('')
    })

    test('a Mac app that fails to hand it over leaves the composer empty', async () => {
        const bridge = installAgentDataBridge({ takeHandoff: jest.fn().mockRejectedValue(new Error('gone')) })
        const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {})
        renderApp('/build?handoff=t1')

        await waitFor(() => expect(bridge.takeHandoff).toHaveBeenCalledWith('t1'))
        await waitFor(() => expect(consoleError).toHaveBeenCalledWith('Taking the handoff failed', expect.any(Error)))
        expect(screen.getByTestId('draft-prompt')).toHaveTextContent('')
        expect(screen.getByTestId('location')).toHaveTextContent(/^\/build$/)
        consoleError.mockRestore()
    })
})
