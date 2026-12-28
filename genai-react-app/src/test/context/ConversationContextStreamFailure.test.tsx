import React from 'react';
import { render, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { AIVendor } from '../../constants/vendors';
import { ConversationProvider, useConversation } from '../../context/ConversationContext';
import {
    generateTextStream,
    StreamGenerationError,
    StreamTruncatedError,
} from '../../services/generateTextStreamService';
import { getConversation } from '../../services/conversationService';
import { reattachRun } from '../../services/reattachRunService';
import { createConversationTitle } from '../../services/createConversationTitleService';
import { fetchWithRetry } from '../../utils/apiUtils';
import { localTime } from '../../utils/serverMessage';
import { getPaygo, setPaygoCustomer } from '../../stores/paygoStore';

const mockLogout = jest.fn();
const mockShowToast = jest.fn();
let mockHostIdentity: { mode: string } | null = null;
const mockGetToken = jest.fn();
const ONE_MODEL = [{ aiVendor: 'OPENAI', model: 'gpt-4' }];
const TWO_MODELS = [...ONE_MODEL, { aiVendor: 'CLAUDE', model: 'opus' }];
let mockConfig = ONE_MODEL;

jest.mock('../../context/AuthContext', () => ({
    useAuth: () => ({
        customerId: 'user123',
        isAuthenticated: true,
        isSessionAuthenticated: true,
        getAccessTokenSilently: mockGetToken,
        logout: mockLogout,
        hostIdentity: mockHostIdentity,
    }),
}));

jest.mock('../../context/AIContext', () => ({
    useAI: () => ({
        config: mockConfig,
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

jest.mock('../../context/ToastContext', () => ({ useToast: () => ({ showToast: mockShowToast }) }));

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
            <button data-testid="regenerate" onClick={() => conversation.generateResponsesStream(conversation.conversationBlockList[0].conversationBlockId, undefined, null, AIVendor.OPENAI)}>regenerate</button>
            <button data-testid="add" onClick={() => conversation.addNewConversationBlockWithId('next')}>add</button>
            <button data-testid="stream-next" onClick={() => conversation.generateResponsesStream('next', 'and then?')}>stream next</button>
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
        mockGetToken.mockResolvedValue('token');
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

    describe('a reply made again whose message is in an older part of the chat by now', () => {
        const asked = (...replies: object[]) => ({ conversationBlockId: 'b1', prompt: { prompt: 'hi' }, responseMessages: replies });
        const old = { messageId: 'r0', aiVendor: 'OPENAI', text: 'hello', isLoading: false, previousMessageId: 'm1' };
        const since = { conversationBlockId: 'b9', prompt: { prompt: 'since then' }, responseMessages: [{ messageId: 'r9', aiVendor: 'OPENAI', text: 'Since', previousMessageId: 'm9' }] };
        let isSaved = false;
        const read = () => mockGetConversation.mock.calls.map(call => call[2]);

        /** The page shows the message; by the time its reply is made again, two parts have come after it. */
        const regenerate = async (withRun: boolean) => {
            mockGetConversation.mockResolvedValue({ conversationId: 'c1', blocks: [asked(old)], role: 'OWNER' });
            const rendered = renderTester();
            await act(async () => { rendered.getByTestId('load').click(); });
            mockGetConversation.mockReset();
            isSaved = false;
            mockGetConversation.mockImplementation(async (_token: string, _id: string, cursor?: string) => ({
                conversationId: 'c1',
                role: 'OWNER',
                older: cursor === 'p1' ? null : { cursor: cursor ? 'p1' : 'p2', turns: 1, usage: [] },
                blocks: cursor === 'p1' ? [asked(old, { ...old, messageId: 'rm1', text: isSaved ? 'the full answer' : '' })] : [since],
            }));
            mockGenerate.mockImplementation((...args: any[]) => {
                args[3]?.({ conversationId: 'c1', responseMessageId: 'rm1' });
                if (withRun) args.find(arg => arg?.onRun)?.onRun('run-1');
                args[2]?.('the fu');
                return Promise.reject(new StreamTruncatedError('Connection lost'));
            });
            return rendered;
        };

        test('its saved copy is found there, each look but the first starting at that part', async () => {
            const { getByTestId } = await regenerate(false);
            await act(async () => { getByTestId('regenerate').click(); });
            await pollIntervals(1);
            expect(read()).toEqual([undefined, 'p2', 'p1']);
            expect(getByTestId('loading')).toHaveTextContent('true');
            isSaved = true;
            await pollIntervals(1);
            expect(read()).toEqual([undefined, 'p2', 'p1', 'p1']);
            expect(getByTestId('text')).toHaveTextContent('the full answer');
            expect(getByTestId('loading')).toHaveTextContent('false');
            expect(getByTestId('error').textContent).toBe('');
        });

        test('its run was over before the page came back: the whole answer takes the place of the part that streamed', async () => {
            const { getByTestId } = await regenerate(true);
            isSaved = true;
            mockReattach.mockResolvedValue(false);
            await act(async () => { getByTestId('regenerate').click(); });
            await act(async () => { jest.advanceTimersByTime(1000); });
            expect(mockReattach).toHaveBeenCalled();
            expect(getByTestId('text')).toHaveTextContent('the full answer');
            expect(getByTestId('loading')).toHaveTextContent('false');
        });
    });

    describe('the sign-in is refused', () => {
        beforeEach(() => {
            mockLogout.mockClear();
            mockShowToast.mockClear();
            mockGenerate.mockImplementation(realGenerateTextStream);
            models();
        });
        afterEach(() => {
            mockHostIdentity = null;
            mockConfig = ONE_MODEL;
        });

        const refused = () => new Response('{}', { status: 401 });
        let asked = 0;
        /** What the models asked get, in turn; after that, each one is refused. */
        const models = (...answers: unknown[]) => {
            asked = 0;
            mockFetchWithRetry.mockImplementation(async (url: string) => {
                if (!url.includes('generate-text-stream')) return new Response('{}', { status: 200 });
                asked += 1;
                return answers.shift() ?? refused();
            });
        };
        /** The headers that say the server has the message; the reply goes on. */
        const answered = {
            ok: true,
            status: 200,
            headers: new Map([['X-Conversation-Id', 'c1'], ['X-Message-Id', 'm1'], ['X-Response-Message-Id', 'rm1']]),
            body: { getReader: () => ({ read: () => new Promise(() => {}), releaseLock: jest.fn() }) },
        };

        const press = async (...what: string[]) => {
            const rendered = renderTester();
            for (const testId of what) {
                await act(async () => { rendered.getByTestId(testId).click(); });
                await act(async () => { jest.advanceTimersByTime(1000); });
                await act(async () => {});
            }
            return rendered;
        };
        const saysOnly = (text: string) => {
            expect(mockShowToast.mock.calls).toEqual([[text]]);
            expect(mockLogout).toHaveBeenCalledTimes(1);
            expect(mockLogout).toHaveBeenCalledWith(expect.objectContaining({ localOnly: true }));
        };
        const NOT_SENT = "Session expired. Your message wasn't sent and is no longer on this device. Log in to write it again.";
        const SENT = 'Session expired before every model answered. Your message is in the chat. Log in to see it.';
        const UNSURE = "Session expired. Your message may not have been sent. Log in to check, and write it again if it isn't there.";

        describe('in a browser the session is over, and it says what became of the message', () => {
            const chat = (reply: object) => mockGetConversation.mockResolvedValue({
                conversationId: 'c1',
                blocks: [{ conversationBlockId: 'b1', prompt: { prompt: 'hi' }, responseMessages: [{ messageId: 'rm1', aiVendor: 'OPENAI', text: 'hello', isLoading: false, ...reply }] }],
                role: 'OWNER',
            });

            test('the one model asked refused it: it is lost', async () => {
                await press('stream');
                saysOnly(NOT_SENT);
            });

            test('it was over before any model was asked: it is lost', async () => {
                mockConfig = TWO_MODELS;
                mockGetToken.mockRejectedValue(Object.assign(new Error('Login required'), { error: 'login_required' }));
                await press('stream');
                saysOnly(NOT_SENT);
                expect(asked).toBe(0);
            });

            test('Regenerate of a message that the server has: only the reply is missing', async () => {
                chat({ previousMessageId: 'm1' });
                await press('load', 'regenerate');
                saysOnly("Session expired. The response wasn't regenerated. Log in to try again.");
            });

            test("Regenerate of a message that the server never said it has: nobody knows", async () => {
                await press('regenerate');
                saysOnly(UNSURE);
            });

            test('a new chat, one model answered and the next refused: the message is in the chat', async () => {
                mockConfig = TWO_MODELS;
                models(answered);
                await press('stream');
                expect(asked).toBe(2);
                saysOnly(SENT);
            });

            test('a later message, one model answered and the other refused: the message is in the chat', async () => {
                mockConfig = TWO_MODELS;
                chat({ previousMessageId: 'm0' });
                models(answered, new Promise(resolve => { setTimeout(() => resolve(refused()), 100); }));
                await press('load', 'add', 'stream-next');
                saysOnly(SENT);
            });

            test('a later message, one model refused and the other not heard from yet: nobody knows', async () => {
                mockConfig = TWO_MODELS;
                chat({ previousMessageId: 'm0' });
                models(new Promise(() => {}));
                await press('load', 'add', 'stream-next');
                saysOnly(UNSURE);
            });
        });

        test.each(['stream', 'regenerate'] as const)('in the Mac app the message stays, and its card says why it has no response: %s', async what => {
            mockHostIdentity = { mode: 'signedIn' };
            const { getByTestId } = await press(what);
            expect(getByTestId('error').textContent).toBe("Your sign-in wasn't accepted, so there is no response. Try again, or copy your message first, then log out and log in.");
            expect(getByTestId('loading')).toHaveTextContent('false');
            expect(mockShowToast).not.toHaveBeenCalled();
            expect(mockLogout).not.toHaveBeenCalled();
        });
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
