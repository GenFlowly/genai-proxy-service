import React from 'react';
import { render, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ConversationProvider, useConversation } from '../../context/ConversationContext';
import { generateTextStream } from '../../services/generateTextStreamService';
import { createConversationTitle } from '../../services/createConversationTitleService';
import { customerAgentsCache } from '../../services/defaultsCacheService';
import { HostIdentity, LOCAL_IDENTITY } from '../../utils/macBridge';

const mockAuth: { customerId: string; hostIdentity: HostIdentity | null } = { customerId: 'user123', hostIdentity: null };
jest.mock('../../context/AuthContext', () => ({
    useAuth: () => ({
        customerId: mockAuth.customerId,
        hostIdentity: mockAuth.hostIdentity,
        isAuthenticated: true,
        isSessionAuthenticated: true,
        getAccessTokenSilently: jest.fn().mockResolvedValue('token'),
    }),
}));

const mockAI: { config: { aiVendor: string; model: string }[]; selectedCodeAgentId: string | null } = { config: [], selectedCodeAgentId: 'GRP_CODEX' };
jest.mock('../../context/AIContext', () => ({
    useAI: () => ({
        config: mockAI.config,
        setSupplementalText: jest.fn(),
        customerInstructions: [],
        systemPrompt: '',
        setSystemPrompt: jest.fn(),
        selectedInstructionId: null,
        setSelectedInstructionId: jest.fn(),
        selectedAgentId: 'GRP_CHAT',
        selectedCodeAgentId: mockAI.selectedCodeAgentId,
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

const CACHED: HostIdentity = { mode: 'cached', user: { id: 'c-9', name: 'Ada' } };
const SIGNED_IN: HostIdentity = { mode: 'signedIn', user: { id: 'c-9', name: 'Ada' } };

const Tester = () => {
    const conversation = useConversation();
    return (
        <div>
            <div data-testid="blocks">{conversation.conversationBlockList.length}</div>
            <button data-testid="stream" onClick={() => conversation.generateResponsesStream('conv-default', 'Fix the build')}>stream</button>
        </div>
    );
};

const renderAt = (path: string) =>
    render(<MemoryRouter initialEntries={[path]}><ConversationProvider><Tester /></ConversationProvider></MemoryRouter>);

const agent = (graphId: string, config: string | null, overrides: Record<string, unknown> = {}) => ({
    graphId,
    name: graphId,
    isDefault: false,
    entryPoint: 'n1',
    maxIterations: 5,
    edges: '[]',
    nodes: config === null ? [{ nodeId: 'n1', nodeType: 'GENERATION', name: 'Answer', config: '{}' }] : [{ nodeId: 'n1', nodeType: 'CODING_AGENT', name: 'Code', config }],
    ...overrides,
});

let customerSeq = 0;
const sentConfig = () => mockGenerate.mock.calls.map(call => call[1].aiConfig);

describe('a Build turn without the account', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        customerSeq += 1;
        mockAuth.customerId = `user-${customerSeq}`;
        mockAuth.hostIdentity = LOCAL_IDENTITY;
        mockAI.config = [];
        mockAI.selectedCodeAgentId = 'GRP_CODEX';
        customerAgentsCache.save(mockAuth.customerId, {
            agents: [
                agent('GRP_CHAT', null, { isDefault: true }),
                agent('GRP_CODEX', '{"agent":"codex"}'),
                agent('GRP_CLAUDE', '{"agent":"claude-code","model":"claude-opus-4-5"}'),
            ],
        }, 1);
        mockCreateTitle.mockResolvedValue({ title: 'Build title' });
        mockGenerate.mockImplementation((...args: any[]) => {
            args[3]?.({ conversationId: 'c-build', responseMessageId: 'rm1' });
            args[2]?.('done');
            return Promise.resolve();
        });
    });

    test("as this Mac, the Code agent's CLI is the vendor and the model, with no model picked", async () => {
        const { getByTestId } = renderAt('/build');
        await act(async () => { getByTestId('stream').click(); });

        expect(sentConfig()).toEqual([{ aiVendor: 'codex', model: 'codex' }]);
        expect(mockGenerate.mock.calls[0][1].agentId).toBe('GRP_CODEX');
        expect(mockShowToast).not.toHaveBeenCalled();
    });

    test("the step's own model rides along when it names one", async () => {
        mockAI.selectedCodeAgentId = 'GRP_CLAUDE';
        const { getByTestId } = renderAt('/build');
        await act(async () => { getByTestId('stream').click(); });

        expect(sentConfig()).toEqual([{ aiVendor: 'claude-code', model: 'claude-opus-4-5' }]);
    });

    test('a cached account runs the same way', async () => {
        mockAuth.hostIdentity = CACHED;
        const { getByTestId } = renderAt('/build');
        await act(async () => { getByTestId('stream').click(); });

        expect(sentConfig()).toEqual([{ aiVendor: 'codex', model: 'codex' }]);
    });

    test("the CLI takes the place of the models card's picks, even when some are on", async () => {
        mockAI.config = [{ aiVendor: 'OPENAI', model: 'gpt-5.4-nano' }];
        const { getByTestId } = renderAt('/build');
        await act(async () => { getByTestId('stream').click(); });

        expect(sentConfig()).toEqual([{ aiVendor: 'codex', model: 'codex' }]);
    });

    test('signed in through the host, the turn sends the models picked, as on the website', async () => {
        mockAuth.hostIdentity = SIGNED_IN;
        mockAI.config = [{ aiVendor: 'OPENAI', model: 'gpt-5.4-nano' }];
        const { getByTestId } = renderAt('/build');
        await act(async () => { getByTestId('stream').click(); });

        expect(sentConfig()).toEqual([{ aiVendor: 'OPENAI', model: 'gpt-5.4-nano' }]);
    });

    test('signed in through the host with no model picked, nothing is sent and the card is asked for one', async () => {
        mockAuth.hostIdentity = SIGNED_IN;
        const { getByTestId } = renderAt('/build');
        await act(async () => { getByTestId('stream').click(); });

        expect(mockGenerate).not.toHaveBeenCalled();
        expect(mockShowToast).toHaveBeenCalledWith('Select at least one vendor and model.');
    });

    test('in a browser with no host, nothing changes either', async () => {
        mockAuth.hostIdentity = null;
        const { getByTestId } = renderAt('/build');
        await act(async () => { getByTestId('stream').click(); });

        expect(mockGenerate).not.toHaveBeenCalled();
        expect(mockShowToast).toHaveBeenCalledWith('Select at least one vendor and model.');
    });

    test('Chat as this Mac gets no CLI: it runs on the server, with the account', async () => {
        const { getByTestId } = renderAt('/chat');
        await act(async () => { getByTestId('stream').click(); });

        expect(mockGenerate).not.toHaveBeenCalled();
        expect(mockShowToast).toHaveBeenCalledWith('Select at least one vendor and model.');
    });

    test('with no Code agent on this Mac, nothing is sent', async () => {
        customerAgentsCache.save(mockAuth.customerId, { agents: [agent('GRP_CHAT', null)] }, 1);
        const { getByTestId } = renderAt('/build');
        await act(async () => { getByTestId('stream').click(); });

        expect(mockGenerate).not.toHaveBeenCalled();
    });
});
