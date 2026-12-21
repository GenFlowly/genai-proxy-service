import React from 'react';
import { render, act } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { ConversationProvider, useConversation } from '../../context/ConversationContext';
import { generateTextStream } from '../../services/generateTextStreamService';
import { createConversationTitle } from '../../services/createConversationTitleService';
import { forkConversation } from '../../services/conversationHistoryService';
import { CONVERSATION_LIST_CHANGED_EVENT } from '../../constants/events';
import { customerAgentsCache } from '../../services/defaultsCacheService';

const mockAuth = { customerId: 'user123' };
jest.mock('../../context/AuthContext', () => ({
    useAuth: () => ({
        customerId: mockAuth.customerId,
        isAuthenticated: true,
        isSessionAuthenticated: true,
        getAccessTokenSilently: jest.fn().mockResolvedValue('token'),
    }),
}));

const mockPicks = { selectedAgentId: 'GRP_CHAT' as string | null, selectedCodeAgentId: 'GRP_CODER' as string | null };
jest.mock('../../context/AIContext', () => ({
    useAI: () => ({
        config: [{ aiVendor: 'OPENAI', model: 'gpt-5.4-nano' }],
        setSupplementalText: jest.fn(),
        customerInstructions: [],
        systemPrompt: '',
        setSystemPrompt: jest.fn(),
        selectedInstructionId: null,
        setSelectedInstructionId: jest.fn(),
        ...mockPicks,
    }),
}));

const mockShowToast = jest.fn();
jest.mock('../../context/ToastContext', () => ({ useToast: () => ({ showToast: mockShowToast }) }));

jest.mock('../../services/generateTextStreamService', () => ({
    ...jest.requireActual('../../services/generateTextStreamService'),
    generateTextStream: jest.fn(),
}));
jest.mock('../../services/reattachRunService');
jest.mock('../../services/conversationService');
jest.mock('../../services/conversationHistoryService');
jest.mock('../../services/cancelGenerationService');
jest.mock('../../services/generateTextService');
jest.mock('../../services/getAIUsageService');
jest.mock('../../services/createConversationTitleService');

const mockGenerate = generateTextStream as jest.Mock;
const mockCreateTitle = createConversationTitle as jest.Mock;
const mockFork = forkConversation as jest.Mock;

const Tester = () => {
    const conversation = useConversation();
    const location = useLocation();
    return (
        <div>
            <div data-testid="path">{location.pathname}</div>
            <div data-testid="space">{conversation.conversationSpace ?? 'none'}</div>
            <button data-testid="stream" onClick={() => conversation.generateResponsesStream('conv-default', 'Fix the build')}>stream</button>
            <button data-testid="reset" onClick={() => conversation.resetConversation()}>reset</button>
            <button data-testid="fork" onClick={() => conversation.forkConversation?.('msg-1')}>fork</button>
        </div>
    );
};

const renderAt = (path: string) =>
    render(<MemoryRouter initialEntries={[path]}><ConversationProvider><Tester /></ConversationProvider></MemoryRouter>);

const agent = (graphId: string, coding: boolean, overrides: Record<string, unknown> = {}) => ({
    graphId,
    name: graphId,
    isDefault: false,
    entryPoint: 'n1',
    maxIterations: 5,
    edges: '[]',
    nodes: coding ? [{ nodeId: 'n1', nodeType: 'CODING_AGENT', name: 'Code', config: '{}' }] : [],
    ...overrides,
});

let customerSeq = 0;

describe('ConversationContext on Build', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        // Each test its own account: the agents cache is module state
        customerSeq += 1;
        mockAuth.customerId = `user-${customerSeq}`;
        mockPicks.selectedAgentId = 'GRP_CHAT';
        mockPicks.selectedCodeAgentId = 'GRP_CODER';
        mockCreateTitle.mockResolvedValue({ title: 'Build title' });
        mockGenerate.mockImplementation((...args: any[]) => {
            args[3]?.({ conversationId: 'c-build', responseMessageId: 'rm1' });
            args[2]?.('done');
            return Promise.resolve();
        });
    });

    test('a new chat started under /build lands on /build/:id, in the build space', async () => {
        const { getByTestId } = renderAt('/build');

        await act(async () => { getByTestId('stream').click(); });

        expect(getByTestId('path')).toHaveTextContent(/^\/build\/c-build$/);
        expect(getByTestId('space')).toHaveTextContent('build');
    });

    test("a reply that ends refreshes Build's list only", async () => {
        const changes: unknown[] = [];
        const listen = (e: Event) => changes.push((e as CustomEvent).detail);
        window.addEventListener(CONVERSATION_LIST_CHANGED_EVENT, listen);
        try {
            const { getByTestId } = renderAt('/build');
            await act(async () => { getByTestId('stream').click(); });
        } finally {
            window.removeEventListener(CONVERSATION_LIST_CHANGED_EVENT, listen);
        }
        expect(changes).toEqual([{ space: 'build' }]);
    });

    test('New Chat under /build stays on /build', async () => {
        const { getByTestId } = renderAt('/build/c-1');

        await act(async () => { getByTestId('reset').click(); });

        expect(getByTestId('path')).toHaveTextContent(/^\/build$/);
        expect(getByTestId('space')).toHaveTextContent('none');
    });

    test('New Chat under /chat stays on /chat', async () => {
        const { getByTestId } = renderAt('/chat/c-1');

        await act(async () => { getByTestId('reset').click(); });

        expect(getByTestId('path')).toHaveTextContent(/^\/chat$/);
    });

    test('a fork made on Build opens on Build', async () => {
        mockFork.mockResolvedValue({ conversationId: 'c-fork', title: 'Forked', parentConversationId: 'c-build' });
        const { getByTestId } = renderAt('/build');
        await act(async () => { getByTestId('stream').click(); });

        await act(async () => { getByTestId('fork').click(); });

        expect(mockFork).toHaveBeenCalledWith('token', 'c-build', 'msg-1');
        expect(getByTestId('path')).toHaveTextContent(/^\/build\/c-fork$/);
    });

    describe("the turn's agent", () => {
        const sentAgentId = () => mockGenerate.mock.calls[0][1].agentId;

        test("under /build it is Build's pick", async () => {
            const { getByTestId } = renderAt('/build');
            await act(async () => { getByTestId('stream').click(); });
            expect(sentAgentId()).toBe('GRP_CODER');
        });

        test("under /chat it is Chat's pick", async () => {
            const { getByTestId } = renderAt('/chat');
            await act(async () => { getByTestId('stream').click(); });
            expect(sentAgentId()).toBe('GRP_CHAT');
        });

        test('a Build pick that is no longer a Code agent gives way to the first Code agent', async () => {
            customerAgentsCache.save(mockAuth.customerId, { agents: [agent('GRP_CHAT', false), agent('GRP_A', true), agent('GRP_B', true)] }, 1);
            const { getByTestId } = renderAt('/build');
            await act(async () => { getByTestId('stream').click(); });
            expect(sentAgentId()).toBe('GRP_A');
        });

        test("without a pick, Build runs the default Code agent", async () => {
            mockPicks.selectedCodeAgentId = null;
            customerAgentsCache.save(mockAuth.customerId, { agents: [agent('GRP_A', true), agent('GRP_B', true, { isDefault: true })] }, 1);
            const { getByTestId } = renderAt('/build');
            await act(async () => { getByTestId('stream').click(); });
            expect(sentAgentId()).toBe('GRP_B');
        });

        test('with no Code agent on the account, nothing is sent from Build', async () => {
            customerAgentsCache.save(mockAuth.customerId, { agents: [agent('GRP_CHAT', false)] }, 1);
            const { getByTestId } = renderAt('/build');
            await act(async () => { getByTestId('stream').click(); });
            expect(mockGenerate).not.toHaveBeenCalled();
            expect(mockShowToast).toHaveBeenCalledWith(expect.stringContaining('Code agent'));
            expect(getByTestId('path')).toHaveTextContent(/^\/build$/);
        });
    });
});
