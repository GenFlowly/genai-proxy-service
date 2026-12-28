import React from 'react';
import { render, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ConversationProvider, useConversation } from '../../context/ConversationContext';
import {
    generateTextStream,
    REPLY_NOT_SAVED,
    StreamGenerationError,
    StreamTruncatedError,
} from '../../services/generateTextStreamService';
import { getConversation } from '../../services/conversationService';
import { reattachRun } from '../../services/reattachRunService';
import { createConversationTitle } from '../../services/createConversationTitleService';
import { fetchWithRetry } from '../../utils/apiUtils';
import { localTime } from '../../utils/serverMessage';
import { getPaygo, setPaygoCustomer } from '../../stores/paygoStore';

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
        config: [{ aiVendor: 'OPENAI', model: 'gpt-4' }],
        setSupplementalText: jest.fn(),
        customerInstructions: [],
        systemPrompt: '',
        setSystemPrompt: jest.fn(),
        selectedInstructionId: null,
        setSelectedInstructionId: jest.fn(),
        selectedAgentId: null,
    }),
}));

jest.mock('../../context/LayoutContext', () => ({
    useLayout: () => ({
        setLeftSidebarExpanded: jest.fn(),
        setRightSidebarExpanded: jest.fn(),
        setLeftSidebarMinimized: jest.fn(),
        setHistoryWidgetExpanded: jest.fn(),
    }),
}));

jest.mock('../../context/ToastContext', () => ({ useToast: () => ({ showToast: jest.fn() }) }));

jest.mock('../../services/generateTextStreamService', () => ({
    ...jest.requireActual('../../services/generateTextStreamService'),
    generateTextStream: jest.fn(),
}));
jest.mock('../../services/reattachRunService');
jest.mock('../../services/conversationService');
jest.mock('../../services/cancelGenerationService');
jest.mock('../../services/generateTextService');
jest.mock('../../services/getAIUsageService');
jest.mock('../../services/createConversationTitleService');
jest.mock('../../utils/apiUtils', () => ({
    ...jest.requireActual('../../utils/apiUtils'),
    fetchWithRetry: jest.fn(),
}));

const mockGenerate = generateTextStream as jest.Mock;
const mockGetConversation = getConversation as jest.Mock;
const mockReattach = reattachRun as jest.Mock;
const mockCreateTitle = createConversationTitle as jest.Mock;
const mockFetchWithRetry = fetchWithRetry as jest.Mock;
const { generateTextStream: realGenerateTextStream } = jest.requireActual('../../services/generateTextStreamService');

const Tester = () => {
    const conversation = useConversation();
    const message = conversation.conversationBlockList[0]?.responseMessages[0];
    return (
        <div>
            <div data-testid="text">{message?.text ?? ''}</div>
            <div data-testid="error">{message?.error ?? ''}</div>
            <div data-testid="loading">{String(!!message?.isLoading)}</div>
            <div data-testid="activity">{(message?.activity ?? []).map(e => e.type).join(',')}</div>
            <button data-testid="stream" onClick={() => conversation.generateResponsesStream('conv-default')}>stream</button>
            <button data-testid="again" onClick={() => conversation.generateResponsesStream('conv-default', undefined, undefined, 'OPENAI')}>again</button>
            <button data-testid="load" onClick={() => conversation.loadConversation('c1')}>load</button>
        </div>
    );
};

const renderTester = () => render(<MemoryRouter><ConversationProvider><Tester /></ConversationProvider></MemoryRouter>);

const streamThatFails = (error: Error, partialText?: string) => {
    mockGenerate.mockImplementation((...args: any[]) => {
        args[3]?.({ conversationId: 'c1', responseMessageId: 'rm1' });
        if (partialText) args[2]?.(partialText);
        return Promise.reject(error);
    });
};

const TURN_START = { v: 2, at: 0, type: 'turn.start' }
const TURN_END = { v: 2, at: 900, type: 'turn.end', outcome: 'completed' }

const saved = (text: string) => ({
    blocks: [{ responseMessages: [{ messageId: 'rm1', text }] }],
});

const RECOVERY_POLL_MS = 5000;

const pollIntervals = async (count: number) => {
    for (let i = 0; i < count; i++) {
        await act(async () => { jest.advanceTimersByTime(RECOVERY_POLL_MS); });
    }
};

describe('ConversationContext after a failed stream', () => {
    beforeEach(() => {
        jest.useFakeTimers();
        mockCreateTitle.mockResolvedValue({ title: 'A title' });
    });
    afterEach(() => jest.useRealTimers());

    test('a failure with no text shows the error at once, with nothing to poll for', async () => {
        streamThatFails(new StreamGenerationError('Provider said no'));

        const { getByTestId } = renderTester();
        await act(async () => { getByTestId('stream').click(); });

        await act(async () => {});
        expect(getByTestId('error')).toHaveTextContent('Provider said no');
        expect(getByTestId('loading')).toHaveTextContent('false');
        await pollIntervals(2);
        expect(mockGetConversation).not.toHaveBeenCalled();
    });

    test('a failure after some text looks for the saved copy once and keeps the error', async () => {
        streamThatFails(new StreamGenerationError('Provider said no'), 'partial');
        mockGetConversation.mockResolvedValue({ blocks: [] });

        const { getByTestId } = renderTester();
        await act(async () => { getByTestId('stream').click(); });

        await pollIntervals(4);
        expect(getByTestId('error')).toHaveTextContent('Provider said no');
        expect(getByTestId('text')).toHaveTextContent('partial');
        expect(getByTestId('loading')).toHaveTextContent('false');
        expect(mockGetConversation).toHaveBeenCalledTimes(1);
    });

    test('a saved copy of a failed response still replaces the text and stays flagged', async () => {
        streamThatFails(new StreamGenerationError('Provider said no'), 'partial');
        mockGetConversation.mockResolvedValue(saved('partial saved'));

        const { getByTestId } = renderTester();
        await act(async () => { getByTestId('stream').click(); });

        await pollIntervals(1);
        expect(getByTestId('text')).toHaveTextContent('partial saved');
        expect(getByTestId('error')).toHaveTextContent('Provider said no');
    });

    test('a lost connection keeps polling until the saved response appears', async () => {
        streamThatFails(new StreamTruncatedError('Connection lost'));
        mockGetConversation
            .mockResolvedValueOnce({ blocks: [] })
            .mockResolvedValueOnce({ blocks: [] })
            .mockResolvedValue(saved('the full answer'));

        const { getByTestId } = renderTester();
        await act(async () => { getByTestId('stream').click(); });

        await pollIntervals(2);
        expect(getByTestId('text')).toHaveTextContent('');
        expect(getByTestId('loading')).toHaveTextContent('true');
        await pollIntervals(1);
        expect(getByTestId('text')).toHaveTextContent('the full answer');
        expect(mockGetConversation).toHaveBeenCalledTimes(3);
        expect(getByTestId('error').textContent).toBe('');
    });

    test('the saved activity log replaces the one cut off with the connection', async () => {
        mockGenerate.mockImplementation((...args: any[]) => {
            args[3]?.({ conversationId: 'c1', responseMessageId: 'rm1' });
            args[4]?.(TURN_START);
            return Promise.reject(new StreamTruncatedError('Connection lost'));
        });
        mockGetConversation.mockResolvedValue({
            blocks: [{ responseMessages: [{ messageId: 'rm1', text: 'the full answer', activity: [TURN_START, TURN_END] }] }],
        });

        const { getByTestId } = renderTester();
        await act(async () => { getByTestId('stream').click(); });
        await pollIntervals(1);

        expect(getByTestId('text')).toHaveTextContent('the full answer');
        expect(getByTestId('activity')).toHaveTextContent('turn.start,turn.end');
    });

    test('a saved reply with no activity log keeps what streamed', async () => {
        mockGenerate.mockImplementation((...args: any[]) => {
            args[3]?.({ conversationId: 'c1', responseMessageId: 'rm1' });
            args[4]?.(TURN_START);
            return Promise.reject(new StreamTruncatedError('Connection lost'));
        });
        mockGetConversation.mockResolvedValue(saved('the full answer'));

        const { getByTestId } = renderTester();
        await act(async () => { getByTestId('stream').click(); });
        await pollIntervals(1);

        expect(getByTestId('activity')).toHaveTextContent('turn.start');
    });

    describe('a PAYGO refusal', () => {
        beforeEach(() => {
            setPaygoCustomer(null);
            mockGenerate.mockImplementation(realGenerateTextStream);
        });

        test('a FREE limit refused before the reply shows in its place, with the local reset time', async () => {
            const resetsAt = '2099-12-17T00:00:00Z';
            mockFetchWithRetry.mockResolvedValue({
                ok: false,
                status: 429,
                statusText: 'Too Many Requests',
                text: jest.fn().mockResolvedValue(JSON.stringify({
                    error: `You've reached the free plan's usage limit. It resets at ${resetsAt}.`,
                    code: 'LIMIT_REACHED',
                    params: { cap: 'daily_usd', resetsAt },
                })),
            });

            const { getByTestId } = renderTester();
            await act(async () => { getByTestId('stream').click(); });
            await act(async () => {});

            expect(getByTestId('error').textContent)
                .toBe(`You've reached the free plan's usage limit. It resets at ${localTime(resetsAt)}.`);
            expect(getByTestId('loading')).toHaveTextContent('false');
            expect(getPaygo().refusal?.code).toBe('LIMIT_REACHED');
            await pollIntervals(2);
            expect(mockGetConversation).not.toHaveBeenCalled();
        });

        test('no provider for the plan, said in the stream, shows in place of the reply', async () => {
            const read = jest.fn()
                .mockResolvedValueOnce({ done: false, value: new TextEncoder().encode('{"t":"err","v":"x","c":"NO_PLATFORM_KEY"}\n') })
                .mockResolvedValueOnce({ done: true });
            mockFetchWithRetry.mockResolvedValue({
                ok: true,
                status: 200,
                headers: new Map([['X-Conversation-Id', 'c1'], ['X-Response-Message-Id', 'rm1']]),
                body: { getReader: () => ({ read, releaseLock: jest.fn() }) },
            });

            const { getByTestId } = renderTester();
            await act(async () => { getByTestId('stream').click(); });
            await act(async () => {});

            expect(getByTestId('error').textContent)
                .toBe('No AI provider is available for this request right now. Try again later.');
            expect(getPaygo().refusal?.code).toBe('NO_PLATFORM_KEY');
        });
    });

    describe("a reply that couldn't be saved", () => {
        const notSaved = () => new StreamGenerationError("It couldn't be saved.", REPLY_NOT_SAVED);
        const pendingChat = {
            conversationId: 'c1',
            blocks: [{ conversationBlockId: 'b1', prompt: { prompt: 'hi' }, responseMessages: [{ messageId: 'rm1', text: '', isLoading: false }] }],
            role: 'OWNER',
            pendingRuns: [{ messageId: 'rm1', runId: 'run-1' }],
        };

        test('keeps its text under the message, and never takes the reply it was to replace for its own copy', async () => {
            streamThatFails(notSaved(), 'the new answer');
            mockGetConversation.mockResolvedValue(saved('the answer before'));

            const { getByTestId } = renderTester();
            await act(async () => { getByTestId('stream').click(); });
            await pollIntervals(2);

            expect(getByTestId('text').textContent).toBe('the new answer');
            expect(getByTestId('error').textContent).toBe("It couldn't be saved.");
            expect(getByTestId('loading')).toHaveTextContent('false');
            expect(mockGetConversation).not.toHaveBeenCalled();
        });

        test('says so on a stream picked up again after a dropped connection', async () => {
            mockGenerate.mockImplementation((...args: any[]) => {
                args[3]?.({ conversationId: 'c1', responseMessageId: 'rm1' });
                args[args.length - 1].onRun('run-1');
                args[2]?.('the new ');
                return Promise.reject(new StreamTruncatedError('Connection lost'));
            });
            mockReattach.mockImplementation((...args: any[]) => {
                args.find(a => a?.onDelta).onDelta('answer');
                return Promise.reject(notSaved());
            });

            const { getByTestId } = renderTester();
            await act(async () => { getByTestId('stream').click(); });
            await pollIntervals(2);

            expect(getByTestId('text').textContent).toBe('the new answer');
            expect(getByTestId('error').textContent).toBe("It couldn't be saved.");
            expect(getByTestId('loading')).toHaveTextContent('false');
        });

        test('says so when the chat was opened again while it was written', async () => {
            mockGetConversation.mockResolvedValue(pendingChat);
            mockReattach.mockImplementation((...args: any[]) => {
                args.find(a => a?.onDelta).onDelta('the new answer');
                return Promise.reject(notSaved());
            });

            const { getByTestId } = renderTester();
            await act(async () => { getByTestId('load').click(); });
            await pollIntervals(2);

            expect(getByTestId('text').textContent).toBe('the new answer');
            expect(getByTestId('error').textContent).toBe("It couldn't be saved.");
            expect(getByTestId('loading')).toHaveTextContent('false');
            expect(mockGetConversation).toHaveBeenCalledTimes(1);
        });

        test('is asked for again from its own prompt, and the new one takes its place without the message', async () => {
            mockGenerate.mockImplementationOnce((...args: any[]) => {
                args[3]?.({ conversationId: 'c1', messageId: 'u1', responseMessageId: 'rm1' });
                args[2]?.('the new answer');
                return Promise.reject(notSaved());
            });
            const { getByTestId } = renderTester();
            await act(async () => { getByTestId('stream').click(); });
            await pollIntervals(1);

            mockGenerate.mockImplementationOnce((...args: any[]) => {
                args[3]?.({ conversationId: 'c1', messageId: 'u1', responseMessageId: 'rm1' });
                args[2]?.('one more try');
                return Promise.resolve();
            });
            await act(async () => { getByTestId('again').click(); });
            await pollIntervals(1);

            expect(mockGenerate.mock.calls[1][1].regenerateMessageId).toBe('u1');
            expect(getByTestId('text').textContent).toBe('one more try');
            expect(getByTestId('error').textContent).toBe('');
            expect(getByTestId('loading')).toHaveTextContent('false');
        });
    });

    test('a pending run that turns out to have failed shows why, without polling', async () => {
        mockGetConversation.mockResolvedValue({
            conversationId: 'c1',
            blocks: [{ conversationBlockId: 'b1', prompt: { prompt: 'hi' }, responseMessages: [{ messageId: 'rm1', text: '', isLoading: false }] }],
            role: 'OWNER',
            pendingRuns: [{ messageId: 'rm1', runId: 'run-1' }],
        });
        mockReattach.mockRejectedValue(new StreamGenerationError('Provider said no'));

        const { getByTestId } = renderTester();
        await act(async () => { getByTestId('load').click(); });

        await pollIntervals(2);
        expect(getByTestId('error')).toHaveTextContent('Provider said no');
        expect(getByTestId('loading')).toHaveTextContent('false');
        expect(mockGetConversation).toHaveBeenCalledTimes(1);
    });
});
