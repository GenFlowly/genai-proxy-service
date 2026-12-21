import React from 'react';
import { render, act } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { ConversationProvider, useConversation } from '../../context/ConversationContext';
import { generateTextStream } from '../../services/generateTextStreamService';
import { createConversationTitle } from '../../services/createConversationTitleService';
import { forkConversation } from '../../services/conversationHistoryService';
import { CONVERSATION_LIST_CHANGED_EVENT } from '../../constants/events';

jest.mock('../../context/AuthContext', () => ({
    useAuth: () => ({
        customerId: 'user123',
        isAuthenticated: true,
        isSessionAuthenticated: true,
        getAccessTokenSilently: jest.fn().mockResolvedValue('token'),
    }),
}));

jest.mock('../../context/AIContext', () => ({
    useAI: () => ({
        config: [{ aiVendor: 'OPENAI', model: 'gpt-5.4-nano' }],
        setSupplementalText: jest.fn(),
        customerInstructions: [],
        systemPrompt: '',
        setSystemPrompt: jest.fn(),
        selectedInstructionId: null,
        setSelectedInstructionId: jest.fn(),
        selectedAgentId: null,
    }),
}));

jest.mock('../../context/ToastContext', () => ({ useToast: () => ({ showToast: jest.fn() }) }));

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

describe('ConversationContext on Build', () => {
    beforeEach(() => {
        jest.clearAllMocks();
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
});
