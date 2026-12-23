import React from 'react'
import { render, screen, fireEvent, act } from '@testing-library/react'
import '@testing-library/jest-dom'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import ConversationListWidget from '../../../../../components/widgets/CenterWidgets/ConversationListWidget/ConversationListWidget'
import i18n from '../../../../../i18n'

let mockWidgetValue: any = null
jest.mock('@genflowly/component-library', () => ({
    ...jest.requireActual('@genflowly/component-library'),
    ConversationWidgetProvider: ({ value, children }: any) => {
        mockWidgetValue = value
        return <div data-testid="widget-provider">{children}</div>
    },
    ConversationWidget: () => <div data-testid="widget">{mockWidgetValue?.composer?.controls}</div>,
}))
jest.mock('../../../../../components/widgets/CenterWidgets/ConversationListWidget/InstructionChip', () => ({
    __esModule: true,
    default: ({ onClick }: { onClick: () => void }) => <button data-testid="instruction-chip" onClick={onClick}>chip</button>,
}))
jest.mock('../../../../../components/common/InstructionPickerModal/InstructionPickerModal', () => ({
    __esModule: true,
    default: ({ isOpen, onSelect, onClose }: any) => isOpen ? (
        <div data-testid="instruction-picker">
            <button data-testid="pick" onClick={() => onSelect({ id: 'I7', instruction: 'Be brief' })}>pick</button>
            <button data-testid="close" onClick={onClose}>close</button>
        </div>
    ) : null,
}))

const mockConversation = jest.fn()
const mockRunHitl: any = { awaitingInputs: {}, submitRunAnswer: jest.fn(), stopRun: jest.fn() }
jest.mock('../../../../../context/ConversationContext', () => ({
    useConversation: () => mockConversation(),
    useConversationUI: () => ({ setEditorPrompt: jest.fn(), setActiveViewportItem: jest.fn() }),
    useRunHitl: () => mockRunHitl,
}))
const mockLoginWithRedirect = jest.fn()
let mockAuth: any = {}
jest.mock('../../../../../context/AuthContext', () => ({
    useAuth: () => mockAuth,
}))
const mockSetSelectedInstructionId = jest.fn()
const mockSetSystemPrompt = jest.fn()
jest.mock('../../../../../context/AIContext', () => ({
    useAI: () => ({ setSelectedInstructionId: mockSetSelectedInstructionId, setSystemPrompt: mockSetSystemPrompt }),
}))
jest.mock('../../../../../context/LayoutContext', () => ({
    useLayout: () => ({ isChatSidebarExpanded: true, isAiDockExpanded: false }),
}))
jest.mock('../../../../../context/ToastContext', () => ({ useToast: () => ({ showToast: jest.fn() }) }))
jest.mock('../../../../../hooks/useVendorDisplayNames', () => ({ useVendorDisplayNames: () => (id: string) => id }))
let mockCodeAgentNeeded = false
jest.mock('../../../../../hooks/useSpaceAgents', () => ({ useCodeAgentNeeded: () => mockCodeAgentNeeded }))
let mockLocalCodeAgent: any = null
jest.mock('../../../../../hooks/useLocalCodeAgent', () => ({
    ...jest.requireActual('../../../../../hooks/useLocalCodeAgent'),
    useLocalCodeAgent: () => mockLocalCodeAgent,
}))

function Location(): React.ReactElement {
    const { pathname, state } = useLocation()
    return <div data-testid="location" data-state={JSON.stringify(state)}>{pathname}</div>
}

const renderWidget = (path: string | { pathname: string; state: unknown } = '/chat') => render(
    <MemoryRouter initialEntries={[path]}>
        <Routes>
            <Route path="/chat" element={<ConversationListWidget />} />
            <Route path="/chat/c-open" element={<ConversationListWidget />} />
            <Route path="/build" element={<ConversationListWidget />} />
            <Route path="/build/c1" element={<ConversationListWidget />} />
            <Route path="*" element={<Location />} />
        </Routes>
    </MemoryRouter>
)

describe('ConversationListWidget', () => {
    beforeEach(() => {
        jest.clearAllMocks()
        mockCodeAgentNeeded = false
        mockLocalCodeAgent = null
        mockWidgetValue = null
        mockAuth = { isAuthenticated: true, aiVendorAPIKeyStatusList: [], getAccessTokenSilently: jest.fn(), loginWithRedirect: mockLoginWithRedirect, hostIdentity: null }
        mockConversation.mockReturnValue({ conversationBlockList: [], conversationRole: 'OWNER' })
    })

    describe('Chat without an account', () => {
        const LOCAL = { mode: 'local', user: { id: 'local', name: 'This Mac' } }
        const CACHED = { mode: 'cached', user: { id: 'c-9', name: 'Ada' } }
        const SIGNED_IN = { mode: 'signedIn', user: { id: 'c-9', name: 'Ada' } }

        test.each([['local', LOCAL], ['cached', CACHED]])("%s: a new chat has no composer, only the panel, whose Sign in is the host's", (_mode, identity) => {
            mockAuth.hostIdentity = identity
            mockConversation.mockReturnValue({ conversationId: '', conversationBlockList: [], conversationRole: 'OWNER' })
            renderWidget('/chat')

            expect(screen.queryByTestId('widget')).not.toBeInTheDocument()
            expect(screen.getByTestId('conversation-chat-needs-account')).toHaveTextContent('Chat needs your Unbiase AI account')
            fireEvent.click(screen.getByTestId('chat-needs-account-sign-in'))
            expect(mockLoginWithRedirect).toHaveBeenCalledTimes(1)
        })

        test('an open conversation stays readable, with no composer and the panel under it', () => {
            mockAuth.hostIdentity = LOCAL
            mockConversation.mockReturnValue({ conversationId: 'c-open', conversationBlockList: [], conversationRole: 'OWNER' })
            renderWidget('/chat/c-open')

            expect(screen.getByTestId('widget')).toBeInTheDocument()
            expect(mockWidgetValue.composer.canCompose).toBe(false)
            expect(screen.getByTestId('conversation-chat-needs-account')).toBeInTheDocument()
        })

        test('signed in through the host, Chat has its composer and no panel', () => {
            mockAuth.hostIdentity = SIGNED_IN
            renderWidget('/chat')

            expect(screen.getByTestId('widget')).toBeInTheDocument()
            expect(mockWidgetValue.composer.canCompose).toBe(true)
            expect(screen.queryByTestId('conversation-chat-needs-account')).not.toBeInTheDocument()
        })

        test('Build as this Mac keeps its composer: it runs here', () => {
            mockAuth.hostIdentity = LOCAL
            renderWidget('/build')

            expect(screen.getByTestId('widget')).toBeInTheDocument()
            expect(mockWidgetValue.composer.canCompose).toBe(true)
            expect(screen.queryByTestId('conversation-chat-needs-account')).not.toBeInTheDocument()
        })
    })

    describe("Build without the account, with a Code agent", () => {
        const LOCAL = { mode: 'local', user: { id: 'local', name: 'This Mac' } }
        const codex = { agent: { graphId: 'GRP_CODEX' }, cli: 'codex', model: null, aiConfig: { aiVendor: 'codex', model: 'codex' } }

        test("the agent's CLI stands in as a vendor with a key, so the composer's Generate is on", () => {
            mockAuth.hostIdentity = LOCAL
            mockLocalCodeAgent = codex
            renderWidget('/build')

            expect(mockWidgetValue.composer.canCompose).toBe(true)
            expect(mockWidgetValue.auth.aiVendorAPIKeyStatusList).toEqual([
                expect.objectContaining({ aiVendor: 'codex', isAPIKeyValid: true }),
            ])
        })

        test("the account's keys stay, with the CLI beside them", () => {
            mockAuth.hostIdentity = { mode: 'cached', user: { id: 'c-9', name: 'Ada' } }
            mockAuth.aiVendorAPIKeyStatusList = [{ aiVendor: 'OPENAI', isAPIKeyValid: false }]
            mockLocalCodeAgent = codex
            renderWidget('/build')

            expect(mockWidgetValue.auth.aiVendorAPIKeyStatusList.map((s: any) => s.aiVendor)).toEqual(['OPENAI', 'codex'])
        })

        test('without a Code agent to run, the keys are the account\'s alone', () => {
            mockAuth.hostIdentity = LOCAL
            renderWidget('/build')

            expect(mockWidgetValue.auth.aiVendorAPIKeyStatusList).toEqual([])
        })
    })

    test('puts the instruction chip in the editor; it opens the picker, which loads the pick', () => {
        renderWidget()

        expect(mockWidgetValue.composer.canCompose).toBe(true)
        expect(mockWidgetValue.layout).toEqual({ isLeftSidebarExpanded: true, isRightSidebarExpanded: false })

        fireEvent.click(screen.getByTestId('instruction-chip'))
        fireEvent.click(screen.getByTestId('pick'))
        expect(mockSetSelectedInstructionId).toHaveBeenCalledWith('I7')
        expect(mockSetSystemPrompt).toHaveBeenCalledWith('Be brief')
        expect(screen.queryByTestId('instruction-picker')).not.toBeInTheDocument()

        fireEvent.click(screen.getByTestId('instruction-chip'))
        fireEvent.click(screen.getByTestId('close'))
        expect(screen.queryByTestId('instruction-picker')).not.toBeInTheDocument()
    })

    test('a view-only viewer gets no editor', () => {
        mockConversation.mockReturnValue({ conversationBlockList: [], conversationRole: 'VIEW' })
        renderWidget()
        expect(mockWidgetValue.composer.canCompose).toBe(false)
    })

    describe('a paused run\'s request', () => {
        const request = { type: 'approval', question: 'Send this email?', request_id: 'NODA:1', run_id: 'run-1', round: 1, max_rounds: 3, can_change: true }
        afterEach(() => { mockRunHitl.awaitingInputs = {} })

        test('the owner gets it to answer and stop, with answers going to the run', () => {
            mockRunHitl.awaitingInputs = { m1: request }
            renderWidget()
            expect(mockWidgetValue.runRequests.waiting).toEqual([
                { messageId: 'm1', request, canAnswer: true, answererName: undefined, source: undefined },
            ])
            mockWidgetValue.runRequests.answer('m1', { request_id: 'NODA:1', decision: 'approve' })
            expect(mockRunHitl.submitRunAnswer).toHaveBeenCalledWith('m1', { request_id: 'NODA:1', decision: 'approve' })
            mockWidgetValue.runRequests.stop('m1')
            expect(mockRunHitl.stopRun).toHaveBeenCalledWith('m1')
        })

        test('a viewer reads it, naming who asked, and can\'t answer or stop', () => {
            mockConversation.mockReturnValue({
                conversationBlockList: [{ conversationBlockId: 'b1', sender: { name: 'Steven' }, responseMessages: [] }],
                conversationRole: 'VIEW',
            })
            mockRunHitl.awaitingInputs = { m1: request }
            renderWidget()
            expect(mockWidgetValue.runRequests.waiting[0]).toMatchObject({ canAnswer: false, answererName: 'Steven' })
            expect(mockWidgetValue.runRequests.stop).toBeUndefined()
        })
    })

    test('How it was inferred opens the run\'s page for the memory', () => {
        renderWidget()
        act(() => mockWidgetValue.services.openMemoryInference('MEM#a1', 'run-1'))
        expect(screen.getByTestId('location')).toHaveTextContent('/memory/MEM%23a1/inference/run-1')
    })

    test('Open in Memory opens the memory', () => {
        renderWidget()
        act(() => mockWidgetValue.services.openMemory('MEM#a1'))
        expect(screen.getByTestId('location')).toHaveTextContent('/memory/MEM%23a1')
    })

    test('Manage in Memory opens the list', () => {
        renderWidget()
        act(() => mockWidgetValue.services.openMemoryPage())
        expect(screen.getByTestId('location')).toHaveTextContent('/memory')
    })

    describe("a source citing one of the customer's past conversations", () => {
        const cited = {
            index: 2,
            title: 'Trip planning',
            url: '',
            origin: 'knowledge' as const,
            ref: { type: 'conversation' as const, key: 'c-7', messageId: 'msg-3' },
        }

        test('opens that conversation on the page, asking for the cited reply', () => {
            renderWidget()
            act(() => mockWidgetValue.services.openSource(cited))
            const location = screen.getByTestId('location')
            expect(location).toHaveTextContent('/chat/c-7')
            expect(JSON.parse(location.dataset.state!)).toEqual({ revealMessageId: 'msg-3' })
        })

        test('opens on the Build page from there, and without a reply to show when it names none', () => {
            renderWidget('/build')
            act(() => mockWidgetValue.services.openSource({ ...cited, ref: { type: 'conversation', key: 'c-7' } }))
            const location = screen.getByTestId('location')
            expect(location).toHaveTextContent('/build/c-7')
            expect(JSON.parse(location.dataset.state!)).toEqual({})
        })

        test('a note or a page goes nowhere through it', () => {
            renderWidget()
            act(() => {
                mockWidgetValue.services.openSource({ ...cited, ref: { type: 'note', key: 'n-1' } })
                mockWidgetValue.services.openSource({ index: 1, title: 'Fed', url: 'https://example.com/fed' })
            })
            expect(screen.queryByTestId('location')).not.toBeInTheDocument()
            expect(screen.getByTestId('widget')).toBeInTheDocument()
        })

        test('the widget is told which reply the navigation asked for', () => {
            renderWidget({ pathname: '/chat/c-open', state: { revealMessageId: 'msg-3' } })
            expect(mockWidgetValue.conversation.revealMessageId).toBe('msg-3')
            expect(mockWidgetValue.conversation.conversationRole).toBe('OWNER')
        })

        test('and of none on an ordinary visit', () => {
            renderWidget()
            expect(mockWidgetValue.conversation.revealMessageId).toBeNull()
        })
    })

    describe('Build without a Code agent', () => {
        beforeEach(() => { mockCodeAgentNeeded = true })

        test('a new chat has no composer, only the note and the way to the Code category', () => {
            mockConversation.mockReturnValue({ conversationId: '', conversationBlockList: [], conversationRole: 'OWNER' })
            renderWidget('/build')

            expect(screen.queryByTestId('widget')).not.toBeInTheDocument()
            expect(screen.getByTestId('conversation-code-agent-needed')).toHaveTextContent('this account has none yet')
            fireEvent.click(screen.getByTestId('code-agent-needed-link'))
            expect(screen.getByTestId('location')).toHaveTextContent('/agents')
        })

        test('an open conversation stays readable, with no new editor and the note under it', () => {
            mockConversation.mockReturnValue({ conversationId: 'c1', conversationBlockList: [], conversationRole: 'OWNER' })
            renderWidget('/build/c1')

            expect(screen.getByTestId('widget')).toBeInTheDocument()
            expect(mockWidgetValue.composer.canCompose).toBe(false)
            expect(screen.getByTestId('conversation-code-agent-needed')).toBeInTheDocument()
        })
    })

    describe('a build conversation outside the Mac app', () => {
        // The server message's text comes with its code (CONVERSATION_OPENS_IN_MAC_APP);
        // added here only while this tree doesn't carry it yet
        const key = 'serverMessages.CONVERSATION_OPENS_IN_MAC_APP'
        beforeAll(() => {
            if (!i18n.exists(key)) i18n.addResource('en', 'translation', key, 'Open in Unbiase Code.')
        })

        test('shows only the note: no turns, no thinking panel, no composer', () => {
            mockConversation.mockReturnValue({
                conversationId: 'c-9',
                conversationBlockList: [],
                conversationRole: 'OWNER',
                conversationSpace: 'build',
                contentWithheld: true,
            })
            mockCodeAgentNeeded = true
            renderWidget('/chat')

            expect(screen.getByTestId('conversation-opens-in-mac-app')).toHaveTextContent(/^Open in Unbiase Code\.$/)
            expect(screen.queryByTestId('widget-provider')).not.toBeInTheDocument()
            expect(screen.queryByTestId('widget')).not.toBeInTheDocument()
            expect(screen.queryByTestId('conversation-code-agent-needed')).not.toBeInTheDocument()
        })
    })
})
