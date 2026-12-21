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
jest.mock('../../../../../context/AuthContext', () => ({
    useAuth: () => ({ isAuthenticated: true, aiVendorAPIKeyStatusList: [], getAccessTokenSilently: jest.fn() }),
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

function Location(): React.ReactElement {
    return <div data-testid="location">{useLocation().pathname}</div>
}

const renderWidget = (path = '/chat') => render(
    <MemoryRouter initialEntries={[path]}>
        <Routes>
            <Route path="/chat" element={<ConversationListWidget />} />
            <Route path="/build/*" element={<ConversationListWidget />} />
            <Route path="*" element={<Location />} />
        </Routes>
    </MemoryRouter>
)

describe('ConversationListWidget', () => {
    beforeEach(() => {
        jest.clearAllMocks()
        mockCodeAgentNeeded = false
        mockWidgetValue = null
        mockConversation.mockReturnValue({ conversationBlockList: [], conversationRole: 'OWNER' })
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
