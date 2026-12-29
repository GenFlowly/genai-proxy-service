import React from 'react';
import { render, act } from '@testing-library/react';
import { MemoryRouter, useLocation, useNavigationType } from 'react-router';
import { ConversationProvider, useConversation } from '../../context/ConversationContext';
import { generateTextStream } from '../../services/generateTextStreamService';
import { createConversationTitle } from '../../services/createConversationTitleService';
import { forkConversation, markConversationRead } from '../../services/conversationHistoryService';
import { CONVERSATION_LIST_CHANGED_EVENT } from '../../constants/events';
import { customerAgentsCache } from '../../services/defaultsCacheService';
import { getConversation } from '../../services/conversationService';
import { ServerMessageError } from '../../utils/serverMessage';
import { noteEngineReady } from '../../stores/engineStore';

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
const mockGetConversation = getConversation as jest.Mock;

const Tester = () => {
    const conversation = useConversation();
    const location = useLocation();
    const navigationType = useNavigationType();
    return (
        <div>
            <div data-testid="path">{location.pathname}</div>
            <div data-testid="state">{JSON.stringify(location.state)}</div>
            <div data-testid="navigation">{navigationType}</div>
            <div data-testid="space">{conversation.conversationSpace ?? 'none'}</div>
            <div data-testid="withheld">{String(conversation.contentWithheld)}</div>
            <div data-testid="blocks">{conversation.conversationBlockList.length}</div>
            <div data-testid="role">{conversation.conversationRole}</div>
            <div data-testid="failure">{JSON.stringify(conversation.openFailure)}</div>
            <div data-testid="shown">{`${conversation.conversationId}|${conversation.conversationTitle ?? ''}`}</div>
            <button data-testid="load" onClick={() => conversation.loadConversation('c-9')}>load</button>
            <button data-testid="stream" onClick={() => conversation.generateResponsesStream('conv-default', 'Fix the build')}>stream</button>
            <button data-testid="reset" onClick={() => conversation.resetConversation()}>reset</button>
            <button data-testid="fork" onClick={() => conversation.forkConversation?.('msg-1')}>fork</button>
        </div>
    );
};

const renderAt = (path: string, state?: unknown) =>
    render(<MemoryRouter initialEntries={[{ pathname: path, state }]}><ConversationProvider><Tester /></ConversationProvider></MemoryRouter>);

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

    test('a fork the server refuses says why, and one that fails otherwise that it failed', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const { getByTestId } = renderAt('/build');
        await act(async () => { getByTestId('stream').click(); });

        mockFork.mockRejectedValueOnce(new ServerMessageError('This chat is too long to fork from here.', 413, 'CONVERSATION_FORK_TOO_LARGE'));
        await act(async () => { getByTestId('fork').click(); });
        expect(mockShowToast).toHaveBeenLastCalledWith('This chat is too long to fork from here.');

        mockFork.mockRejectedValueOnce(new ServerMessageError('Failed to fork conversation: 502 Bad Gateway', 502));
        await act(async () => { getByTestId('fork').click(); });
        expect(mockShowToast).toHaveBeenLastCalledWith('Failed to fork conversation');
        expect(getByTestId('path')).toHaveTextContent(/^\/build\/c-build$/);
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

    describe('a conversation opened on the other space\'s page', () => {
        const MAC_APP = 'Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36 GenflowlyDesktop/0.1.0 runner/7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f';
        let userAgent: jest.SpyInstance | undefined;
        beforeEach(() => sessionStorage.clear());
        afterEach(() => userAgent?.mockRestore());
        const inMacApp = () => {
            userAgent = jest.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue(MAC_APP);
        };
        const loaded = (overrides: Record<string, unknown>) => mockGetConversation.mockResolvedValue({
            conversationId: 'c-9',
            blocks: [{ conversationBlockId: 'b1', prompt: 'Hi', responseMessages: [], isLoading: false, status: 'resolved' }],
            title: 'T',
            role: 'OWNER',
            pendingRuns: [],
            space: 'chat',
            contentWithheld: false,
            ...overrides,
        });

        test('in the Mac app, /chat/:id of a build conversation becomes /build/:id', async () => {
            inMacApp();
            loaded({ space: 'build' });
            const { getByTestId } = renderAt('/chat/c-9');

            await act(async () => { getByTestId('load').click(); });

            expect(getByTestId('path')).toHaveTextContent(/^\/build\/c-9$/);
            expect(getByTestId('navigation')).toHaveTextContent('REPLACE');
            expect(getByTestId('space')).toHaveTextContent('build');
            expect(getByTestId('blocks')).toHaveTextContent('1');
        });

        test('in the Mac app, the reply a cited source asked for comes along', async () => {
            inMacApp();
            loaded({ space: 'build' });
            const { getByTestId } = renderAt('/chat/c-9', { revealMessageId: 'msg-3' });

            await act(async () => { getByTestId('load').click(); });

            expect(getByTestId('path')).toHaveTextContent(/^\/build\/c-9$/);
            expect(JSON.parse(getByTestId('state').textContent!)).toEqual({ revealMessageId: 'msg-3' });
        });

        test("it is no longer the conversation the page's Chat or Build link comes back to", async () => {
            inMacApp();
            sessionStorage.setItem('unbiase:lastConversationPath:chat', '/chat/c-1');
            sessionStorage.setItem('unbiase:lastConversationPath:build', '/build/b-1');
            loaded({ space: 'build' });
            const { getByTestId } = renderAt('/chat/c-9');

            await act(async () => { getByTestId('load').click(); });

            expect(sessionStorage.getItem('unbiase:lastConversationPath:chat')).toBeNull();
            expect(sessionStorage.getItem('unbiase:lastConversationPath:build')).toBe('/build/b-1');
        });

        test('one on its own page keeps what is remembered', async () => {
            sessionStorage.setItem('unbiase:lastConversationPath:chat', '/chat/c-1');
            loaded({ space: 'chat' });
            const { getByTestId } = renderAt('/chat/c-9');

            await act(async () => { getByTestId('load').click(); });

            expect(sessionStorage.getItem('unbiase:lastConversationPath:chat')).toBe('/chat/c-1');
        });

        test('in the Mac app, /build/:id of a chat conversation becomes /chat/:id', async () => {
            inMacApp();
            loaded({ space: 'chat' });
            const { getByTestId } = renderAt('/build/c-9');

            await act(async () => { getByTestId('load').click(); });

            expect(getByTestId('path')).toHaveTextContent(/^\/chat\/c-9$/);
            expect(getByTestId('navigation')).toHaveTextContent('REPLACE');
        });

        test('a chat conversation under /chat/:id stays as it is', async () => {
            inMacApp();
            loaded({ space: 'chat' });
            const { getByTestId } = renderAt('/chat/c-9');

            await act(async () => { getByTestId('load').click(); });

            expect(getByTestId('path')).toHaveTextContent(/^\/chat\/c-9$/);
            expect(getByTestId('navigation')).toHaveTextContent('POP');
            expect(getByTestId('withheld')).toHaveTextContent('false');
        });

        test("in the Mac app, a load that lands after leaving the conversation's page moves nothing", async () => {
            inMacApp();
            loaded({ space: 'build' });
            const { getByTestId } = renderAt('/memory');

            await act(async () => { getByTestId('load').click(); });

            expect(getByTestId('path')).toHaveTextContent(/^\/memory$/);
        });

        test('in a browser, a build conversation stays put with its content withheld, until New Chat', async () => {
            sessionStorage.setItem('unbiase:lastConversationPath:chat', '/chat/c-1');
            loaded({ space: 'build', contentWithheld: true, blocks: [] });
            const { getByTestId } = renderAt('/chat/c-9');

            await act(async () => { getByTestId('load').click(); });

            expect(getByTestId('path')).toHaveTextContent(/^\/chat\/c-9$/);
            expect(sessionStorage.getItem('unbiase:lastConversationPath:chat')).toBeNull();
            expect(getByTestId('withheld')).toHaveTextContent('true');
            expect(getByTestId('space')).toHaveTextContent('build');
            expect(getByTestId('blocks')).toHaveTextContent('0');

            await act(async () => { getByTestId('reset').click(); });
            expect(getByTestId('withheld')).toHaveTextContent('false');
        });
    });

    describe('a conversation the server refuses to open', () => {
        const opened = (id: string) => ({
            conversationId: id, title: 'Trip', role: 'OWNER', pendingRuns: [], space: 'chat', contentWithheld: false,
            blocks: [{ conversationBlockId: 'b1', prompt: 'Hi', responseMessages: [], isLoading: false, status: 'resolved' }],
        });
        beforeEach(() => {
            mockGetConversation.mockReset();
            jest.spyOn(console, 'error').mockImplementation(() => {});
        });
        afterEach(() => jest.restoreAllMocks());

        test.each([
            [413, 'This chat is too long to open here.', false],
            [503, 'The server is busy. Try again shortly.', true],
        ])('%i takes the screen from the chat that was there, with the reason', async (status, message, canRetry) => {
            mockGetConversation.mockResolvedValueOnce(opened('c-1'));
            const { getByTestId } = renderAt('/chat/c-9');
            await act(async () => { getByTestId('load').click(); });
            expect(getByTestId('blocks')).toHaveTextContent('1');
            expect(getByTestId('role')).toHaveTextContent('OWNER');

            mockGetConversation.mockRejectedValueOnce(new ServerMessageError(message, status, 'X'));
            await act(async () => { getByTestId('load').click(); });

            expect(JSON.parse(getByTestId('failure').textContent!)).toMatchObject({ message, canRetry });
            expect(getByTestId('blocks')).toHaveTextContent('0');
            expect(getByTestId('shown')).toHaveTextContent(/^c-9\|$/);
            // Whose chat it is isn't known, so nothing offers to change it.
            expect(getByTestId('role')).toHaveTextContent('VIEW');

            mockGetConversation.mockResolvedValueOnce(opened('c-9'));
            await act(async () => { getByTestId('load').click(); });
            expect(getByTestId('failure')).toHaveTextContent('null');
            expect(getByTestId('role')).toHaveTextContent('OWNER');
            expect(getByTestId('blocks')).toHaveTextContent('1');
        });

        test('one the engine was starting for opens by itself once it is ready, whichever came first; one too long is not asked again (UA-823)', async () => {
            (markConversationRead as jest.Mock).mockResolvedValue(undefined);
            const starting = () => new ServerMessageError('Starting the engine…', 503, 'ENGINE_STARTING');
            mockGetConversation.mockRejectedValueOnce(starting()).mockRejectedValueOnce(starting()).mockResolvedValueOnce(opened('c-9'));
            const { getByTestId } = renderAt('/chat/c-9');
            await act(async () => { getByTestId('load').click(); });
            expect(mockGetConversation).toHaveBeenCalledTimes(1);

            // Ready, but gone again before it answered.
            await act(async () => noteEngineReady());
            expect(mockGetConversation).toHaveBeenCalledTimes(2);
            expect(getByTestId('blocks')).toHaveTextContent('0');
            await act(async () => noteEngineReady());
            expect(getByTestId('shown')).toHaveTextContent('c-9|Trip');
            expect(getByTestId('failure')).toHaveTextContent('null');

            // The refusal lands after the engine got ready.
            let refuse: (error: Error) => void = () => {};
            mockGetConversation.mockReturnValueOnce(new Promise((_resolve, reject) => { refuse = reject; })).mockResolvedValueOnce(opened('c-9'));
            await act(async () => { getByTestId('load').click(); });
            await act(async () => noteEngineReady());
            await act(async () => refuse(starting()));
            expect(mockGetConversation).toHaveBeenCalledTimes(5);
            expect(getByTestId('failure')).toHaveTextContent('null');

            mockGetConversation.mockRejectedValueOnce(new ServerMessageError('Too long', 413));
            await act(async () => { getByTestId('load').click(); });
            await act(async () => noteEngineReady());
            expect(mockGetConversation).toHaveBeenCalledTimes(6);
        });

        test('New Chat leaves the refusal behind', async () => {
            mockGetConversation.mockRejectedValueOnce(new ServerMessageError('Too long', 413));
            const { getByTestId } = renderAt('/chat/c-9');
            await act(async () => { getByTestId('load').click(); });

            await act(async () => { getByTestId('reset').click(); });

            expect(getByTestId('failure')).toHaveTextContent('null');
            expect(getByTestId('blocks')).toHaveTextContent('1');
        });

        test('a refusal that lands after the person went elsewhere changes nothing', async () => {
            mockGetConversation.mockRejectedValueOnce(new ServerMessageError('Too long', 413));
            const { getByTestId } = renderAt('/chat/c-other');

            await act(async () => { getByTestId('load').click(); });

            expect(getByTestId('failure')).toHaveTextContent('null');
            expect(getByTestId('blocks')).toHaveTextContent('1');
        });
    });
});
