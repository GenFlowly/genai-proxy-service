import React from 'react'
import { render, screen, fireEvent, within } from '@testing-library/react'
import '@testing-library/jest-dom'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import type { WebSource } from '@genflowly/component-library'
import ConversationListWidget from '../../../../../components/widgets/CenterWidgets/ConversationListWidget/ConversationListWidget'
import {
    citedConversationRoute,
    revealMessageIdOf,
} from '../../../../../components/widgets/CenterWidgets/ConversationListWidget/citedConversation'

// The real library widget renders the reply; only the app's contexts are stubbed
const mockConversation = jest.fn()
jest.mock('../../../../../context/ConversationContext', () => ({
    useConversation: () => mockConversation(),
    useConversationUI: () => ({ setEditorPrompt: jest.fn(), setActiveViewportItem: jest.fn(), editorPrompt: '' }),
    useRunHitl: () => ({ awaitingInputs: {}, submitRunAnswer: jest.fn(), stopRun: jest.fn() }),
}))
jest.mock('../../../../../context/AuthContext', () => ({
    useAuth: () => ({
        isAuthenticated: true,
        customerId: 'CU1',
        aiVendorAPIKeyStatusList: [{ aiVendor: 'OPENAI', isAPIKeyValid: true }],
        getAccessTokenSilently: jest.fn().mockResolvedValue('tok'),
    }),
}))
jest.mock('../../../../../context/AIContext', () => ({
    useAI: () => ({ setSelectedInstructionId: jest.fn(), setSystemPrompt: jest.fn() }),
}))
jest.mock('../../../../../context/LayoutContext', () => ({
    useLayout: () => ({ isChatSidebarExpanded: true, isAiDockExpanded: false }),
}))
jest.mock('../../../../../context/ToastContext', () => ({ useToast: () => ({ showToast: jest.fn() }) }))
jest.mock('../../../../../hooks/useVendorDisplayNames', () => ({ useVendorDisplayNames: () => (id: string) => id }))
jest.mock('../../../../../hooks/useSpaceAgents', () => ({ useCodeAgentNeeded: () => false }))
jest.mock('../../../../../hooks/useLocalCodeAgent', () => ({ useLocalCodeAgent: () => null }))
jest.mock('../../../../../components/widgets/CenterWidgets/ConversationListWidget/InstructionChip', () => ({
    __esModule: true,
    default: () => null,
}))
jest.mock('../../../../../services/learnedFactsService', () => ({
    getLearnedFacts: jest.fn().mockResolvedValue({ status: 'done', facts: [] }),
    deleteMemoryFact: jest.fn(),
}))

const sources: WebSource[] = [
    { index: 1, title: 'Fed holds rates', url: 'https://example.com/fed' },
    {
        index: 2,
        title: 'Trip planning',
        url: '',
        origin: 'knowledge',
        ref: { type: 'conversation', key: 'c-7', messageId: 'msg-3' },
    },
    { index: 3, title: 'Salary notes', url: '', origin: 'knowledge', ref: { type: 'note', key: 'n-9' } },
    { index: 4, title: 'Re: Offer letter', url: '', origin: 'knowledge', ref: { type: 'email', key: 'e-2' } },
    { index: 5, title: 'report.pdf', url: '', origin: 'attachment', ref: { type: 'attachment', key: 'a-1' } },
    // As someone other than the reply's author receives a source of the author's own
    { index: 6, title: '', url: '', origin: 'knowledge' },
]

const conversation = (overrides: Record<string, unknown> = {}) => ({
    conversationId: 'c-1',
    conversationRole: 'OWNER',
    conversationBlockList: [{
        conversationBlockId: 'block-1',
        prompt: 'What did we decide?',
        status: 'resolved',
        isLoading: false,
        responseMessages: [{
            messageId: 'm-1',
            aiVendor: 'OPENAI',
            text: 'Rates held [1]; the trip [2], the raise [3], the offer [4], the report [5] and more [6].',
            isLoading: false,
            webSources: sources,
            learnedFacts: [],
        }],
    }],
    setActiveBlockId: jest.fn(),
    addNewConversationBlockWithId: jest.fn(),
    generateResponsesStream: jest.fn(),
    stopGenerating: jest.fn(),
    setSelectedResponseForBlock: jest.fn(),
    getSelectedResponseForBlock: () => null,
    getVendorSelectionForBlock: () => ['OPENAI'],
    setVendorSelectionForBlock: jest.fn(),
    selectedResponseByBlock: {},
    ...overrides,
})

function Location(): React.ReactElement {
    const { pathname, state } = useLocation()
    return <div data-testid="location" data-state={JSON.stringify(state)}>{pathname}</div>
}

const renderChat = () => render(
    <MemoryRouter initialEntries={['/chat/c-1']}>
        <Routes>
            <Route path="/chat/c-1" element={<ConversationListWidget />} />
            <Route path="*" element={<Location />} />
        </Routes>
    </MemoryRouter>
)

describe("a reply citing the customer's own material", () => {
    beforeEach(() => {
        Element.prototype.scrollIntoView = jest.fn()
        mockConversation.mockReturnValue(conversation())
    })

    test('lists each by what it is, links only the page, and opens the past conversation at its reply', async () => {
        renderChat()
        // The reply's text renders lazily, its source list with it
        const section = await screen.findByTestId('sources-section', {}, { timeout: 5000 })
        const rows = Array.from(section.querySelectorAll('li')).map(row => row.textContent)
        expect(rows).toEqual([
            '[1]Fed holds rates',
            '[2]Trip planning',
            '[3]Salary notes (note)',
            '[4]Re: Offer letter (email)',
            '[5]report.pdf (attachment)',
            '[6]Knowledge base',
        ])
        const withHref = section.querySelectorAll('a[href]')
        expect(withHref).toHaveLength(1)
        expect(withHref[0]).toHaveAttribute('href', 'https://example.com/fed')
        expect(document.querySelectorAll('a[href=""]')).toHaveLength(0)

        fireEvent.click(within(section).getByRole('link', { name: 'Trip planning' }))
        const location = screen.getByTestId('location')
        expect(location).toHaveTextContent('/chat/c-7')
        expect(JSON.parse(location.dataset.state!)).toEqual({ revealMessageId: 'msg-3' })
    })
})

describe('cited conversation routes', () => {
    test('only a past conversation has one, on the given space, asking for its reply', () => {
        expect(citedConversationRoute(sources[1], 'chat')).toEqual({
            path: '/chat/c-7',
            state: { revealMessageId: 'msg-3' },
        })
        expect(citedConversationRoute({ ...sources[1], ref: { type: 'conversation', key: 'c#7' } }, 'build')).toEqual({
            path: '/build/c%237',
            state: {},
        })
        expect(citedConversationRoute(sources[0], 'chat')).toBeNull()
        expect(citedConversationRoute(sources[2], 'chat')).toBeNull()
        expect(citedConversationRoute(sources[5], 'chat')).toBeNull()
        expect(citedConversationRoute({ ...sources[1], origin: 'training' }, 'chat')).toBeNull()
    })

    test('the reply a navigation asks for is read leniently', () => {
        expect(revealMessageIdOf({ revealMessageId: 'msg-3' })).toBe('msg-3')
        expect(revealMessageIdOf({ revealMessageId: 7 })).toBeNull()
        expect(revealMessageIdOf({ revealMessageId: '' })).toBeNull()
        expect(revealMessageIdOf(null)).toBeNull()
        expect(revealMessageIdOf({ appMenu: true })).toBeNull()
    })
})
