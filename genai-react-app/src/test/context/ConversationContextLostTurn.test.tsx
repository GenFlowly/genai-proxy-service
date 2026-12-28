import React from 'react';
import { render, act } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ConversationProvider, useConversation } from '../../context/ConversationContext';
import { generateTextStream } from '../../services/generateTextStreamService';
import { findLostTurn } from '../../services/lostTurnService';
import { getConversation } from '../../services/conversationService';
import { cancelGeneration } from '../../services/cancelGenerationService';
import { reattachRun } from '../../services/reattachRunService';
import { createConversationTitle } from '../../services/createConversationTitleService';
import { getAIUsageActivity } from '../../services/getAIUsageService';
import { ServerMessageError } from '../../utils/serverMessage';
import { answerCalls } from '../utils/answerCalls';

jest.mock('../../context/AuthContext', () => ({
    useAuth: () => ({
        customerId: 'user123',
        isAuthenticated: true,
        isSessionAuthenticated: true,
        getAccessTokenSilently: mockGetToken,
    }),
}));

const mockGetToken = jest.fn();
let mockConfig: { aiVendor: string; model: string }[] = [];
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
jest.mock('../../context/ToastContext', () => ({ useToast: () => ({ showToast: jest.fn() }) }));

jest.mock('../../services/generateTextStreamService', () => ({
    ...jest.requireActual('../../services/generateTextStreamService'),
    generateTextStream: jest.fn(),
}));
jest.mock('../../services/lostTurnService', () => ({ ...jest.requireActual('../../services/lostTurnService'), findLostTurn: jest.fn() }));
jest.mock('../../services/reattachRunService');
jest.mock('../../services/conversationService');
jest.mock('../../services/cancelGenerationService');
jest.mock('../../services/generateTextService');
jest.mock('../../services/getAIUsageService');
jest.mock('../../services/createConversationTitleService');

const send = generateTextStream as jest.Mock;
const lookFor = findLostTurn as jest.Mock;
const openChat = getConversation as jest.Mock;
const reattach = reattachRun as jest.Mock;

const LOST = 'Something went wrong. This may have been done, so check before you try again.';
const lost = (code = 'ANSWER_LOST', text = LOST) => new ServerMessageError(text, code === 'SERVER_BUSY' ? 503 : 502, code);

let conversation: ReturnType<typeof useConversation>;
const Tester = () => {
    conversation = useConversation();
    return null;
};
const open = () => render(<MemoryRouter><ConversationProvider><Tester /></ConversationProvider></MemoryRouter>);
const sendMessage = async () => {
    await act(async () => { void conversation.generateResponsesStream('conv-default', 'Hello'); });
    await act(async () => { await new Promise(r => setTimeout(r, 250)); });
};
const card = (vendor = 'OPENAI') => conversation.conversationBlockList[0].responseMessages.find(m => m.aiVendor === vendor)!;
const sentTo = () => send.mock.calls.map(([, request]) => [request.aiConfig.aiVendor, request.conversationId]);

describe('a message whose answer never came (UA-851)', () => {
    beforeEach(() => {
        answerCalls({ 'POST /api/v1/conversation/read': {} });
        jest.clearAllMocks();
        mockConfig = [{ aiVendor: 'OPENAI', model: 'gpt-4' }];
        mockGetToken.mockResolvedValue('token');
        jest.spyOn(console, 'error').mockImplementation(() => { });
        (createConversationTitle as jest.Mock).mockResolvedValue({ title: 'A title' });
        (cancelGeneration as jest.Mock).mockResolvedValue(undefined);
        send.mockReset();
        lookFor.mockReset();
        reattach.mockReset();
    });
    afterEach(() => jest.restoreAllMocks());

    test('the reply that runs is found by one look, and streams on in its card', async () => {
        send.mockRejectedValue(lost());
        lookFor.mockResolvedValue({ conversationId: 'c1', reply: { messageId: 'r1', previousMessageId: 'u1', text: '', isLoading: true, aiVendor: 'OPENAI' }, runId: 'run-1' });
        reattach.mockImplementation(async (_token, _run, _chat, callbacks) => { callbacks.onDelta('Hello back'); return true; });
        open();
        await sendMessage();

        expect(send).toHaveBeenCalledTimes(1);
        expect(lookFor).toHaveBeenCalledTimes(1);
        expect(lookFor.mock.calls[0][1]).toMatchObject({ conversationId: '', space: 'chat', prompt: 'Hello', vendor: 'OPENAI' });
        expect(reattach.mock.calls[0].slice(1, 3)).toEqual(['run-1', 'c1']);
        expect(card()).toMatchObject({ messageId: 'r1', previousMessageId: 'u1', text: 'Hello back', isLoading: false });
        expect(card().error).toBeUndefined();
        expect(conversation.conversationId).toBe('c1');
    });

    test('a reply that is saved by then shows whole, at once', async () => {
        send.mockRejectedValue(lost('ENGINE_STOPPED', 'The engine stopped'));
        lookFor.mockResolvedValue({ conversationId: 'c1', reply: { messageId: 'r1', text: 'Hello back', isLoading: false, aiVendor: 'OPENAI', totalTokens: 7 } });
        open();
        await sendMessage();

        expect(card()).toMatchObject({ messageId: 'r1', text: 'Hello back', isLoading: false, totalTokens: 7 });
        expect(card().error).toBeUndefined();
        expect(openChat).not.toHaveBeenCalled();
        expect(reattach).not.toHaveBeenCalled();
    });

    test('a found reply that failed says why', async () => {
        send.mockRejectedValue(lost());
        lookFor.mockResolvedValue({ conversationId: 'c1', reply: { messageId: 'r1', text: '', isLoading: false, aiVendor: 'OPENAI', error: 'Rate limit' } });
        open();
        await sendMessage();
        expect(card()).toMatchObject({ isLoading: false, error: 'Rate limit' });
    });

    test('nothing found: the card says that it may have been done, and nothing is sent again', async () => {
        send.mockRejectedValue(lost());
        lookFor.mockResolvedValue(null);
        open();
        await sendMessage();
        expect(card()).toMatchObject({ isLoading: false, error: LOST });
        expect(send).toHaveBeenCalledTimes(1);
        expect(lookFor).toHaveBeenCalledTimes(1);
    });

    test("a refusal in the server's own words needs no look", async () => {
        send.mockRejectedValue(new ServerMessageError('Out of credit', 402, 'TURN_OUT_OF_CREDIT'));
        open();
        await sendMessage();
        expect(card().error).toBe('Out of credit');
        expect(lookFor).not.toHaveBeenCalled();
    });

    test('an account change needs no look: nothing was done', async () => {
        send.mockRejectedValue(new ServerMessageError('You switched accounts', 409, 'ACCOUNT_CHANGED'));
        open();
        await sendMessage();
        expect(lookFor).not.toHaveBeenCalled();
    });

    test('Stop during the look leaves the card stopped, not failed', async () => {
        send.mockRejectedValue(lost());
        let answer: (found: null) => void = () => { };
        lookFor.mockImplementation(() => new Promise(resolve => { answer = resolve; }));
        open();
        await sendMessage();
        await act(async () => { conversation.stopGenerating('conv-default'); });
        await act(async () => { answer(null); });
        expect(card()).toMatchObject({ isLoading: false, stopReason: 'cancelled' });
        expect(card().error).toBeUndefined();
        expect(cancelGeneration).toHaveBeenCalledTimes(1);
    });

    describe('another chat is opened before the first message of a new one has its answer', () => {
        const openOther = async () => {
            openChat.mockResolvedValue({ conversationId: 'c2', role: 'OWNER', blocks: [] });
            await act(async () => { await conversation.loadConversation('c2'); });
        };
        /** Sends the message, whose answer the test gives. */
        const sendAndWait = async () => {
            let answer: { resolve: () => void; reject: (error: Error) => void; args: any[] };
            send.mockImplementationOnce((...args: any[]) => new Promise<void>((resolve, reject) => { answer = { resolve, reject, args }; }));
            open();
            await sendMessage();
            return answer!;
        };

        test('its run is followed, and its use is read, in its own chat', async () => {
            const { args, reject } = await sendAndWait();
            await act(async () => {
                args[3]({ conversationId: 'c1', messageId: 'u1', responseMessageId: 'r1' });
                args.find(arg => arg?.onRun).onRun('run-1');
            });
            await openOther();
            reattach.mockResolvedValue(true);
            await act(async () => { reject(new TypeError('Load failed')); });
            await act(async () => { await new Promise(r => setTimeout(r, 50)); });
            expect(reattach.mock.calls.map(call => call.slice(1, 3))).toEqual([['run-1', 'c1']]);
            expect((getAIUsageActivity as jest.Mock).mock.calls.map(call => call.slice(1))).toEqual([['c1', 'r1']]);
            expect(conversation.conversationId).toBe('c2');
        });

        test('its next model is not asked in the other chat when the first one fails', async () => {
            mockConfig = [{ aiVendor: 'OPENAI', model: 'gpt-4' }, { aiVendor: 'CLAUDE', model: 'opus' }];
            const { reject } = await sendAndWait();
            await openOther();
            await act(async () => { reject(new ServerMessageError('Bad key', 401, 'KEY_REFUSED')); });
            expect(sentTo()).toEqual([['OPENAI', ''], ['CLAUDE', '']]);
        });

        test('nor is the message sent there when it still waited for the sign-in', async () => {
            let signIn: (token: string) => void = () => { };
            open();
            mockGetToken.mockReturnValueOnce(new Promise(resolve => { signIn = resolve; }));
            await sendMessage();
            await openOther();
            await act(async () => { signIn('token'); });
            expect(sentTo()).toEqual([['OPENAI', '']]);
        });
    });

    test('no other model is asked once the account has left the page', async () => {
        mockConfig = [{ aiVendor: 'OPENAI', model: 'gpt-4' }, { aiVendor: 'CLAUDE', model: 'opus' }];
        let fail: (error: Error) => void = () => { };
        send.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
        const { unmount } = open();
        await sendMessage();
        unmount();
        await act(async () => { fail(lost()); });
        expect(sentTo()).toEqual([['OPENAI', '']]);
        expect(lookFor).not.toHaveBeenCalled();
    });

    test('a run that is followed is left alone once the account has left the page', async () => {
        send.mockRejectedValue(lost());
        lookFor.mockResolvedValue({ conversationId: 'c1', reply: { messageId: 'r1', previousMessageId: 'u1', text: '', isLoading: true, aiVendor: 'OPENAI' }, runId: 'run-1' });
        reattach.mockImplementation(() => new Promise(() => { }));
        const { unmount } = open();
        await sendMessage();
        const signal = reattach.mock.calls[0].find((arg: unknown) => arg instanceof AbortSignal);
        expect(signal.aborted).toBe(false);
        unmount();
        expect(signal.aborted).toBe(true);
    });

    describe('what the look is told', () => {
        const answered = async (...args: any[]) => {
            args[3]({ conversationId: 'c1', messageId: 'u1', responseMessageId: 'r1' });
            args[2]('Hello back');
        };
        const told = () => lookFor.mock.calls[lookFor.mock.calls.length - 1][1];
        const again = async (vendor = 'OPENAI') => {
            await act(async () => { void conversation.generateResponsesStream('conv-default', 'Hello', null, vendor as any); });
            await act(async () => { await new Promise(r => setTimeout(r, 250)); });
        };

        const followUp = async (words: string, ...files: string[]) => {
            await act(async () => { conversation.addNewConversationBlock(); });
            const { conversationBlockId } = conversation.conversationBlockList[conversation.conversationBlockList.length - 1];
            const attachments = files.map(attachmentId => ({ attachmentId, fileName: `${attachmentId}.pdf`, mediaType: 'application/pdf', sizeBytes: 1 }));
            await act(async () => { void conversation.generateResponsesStream(conversationBlockId, words, null, undefined, attachments); });
            await act(async () => { await new Promise(r => setTimeout(r, 250)); });
        };

        test('of a reply made again: its message, the reply it replaces, and that no other is at work', async () => {
            send.mockImplementationOnce(answered).mockRejectedValue(lost());
            lookFor.mockResolvedValue(null);
            open();
            await sendMessage();
            await again();
            expect(told()).toMatchObject({ conversationId: 'c1', messageId: 'u1', replaced: [{ messageId: 'r1', text: 'Hello back' }], sameWordsSentAt: [], siblingsAtWork: false });
        });

        test('of a reply made again more than once: every version that the page has shown', async () => {
            const versions = ['r1', 'r2'];
            send.mockImplementation(async (...args: any[]) => {
                const responseMessageId = versions.shift();
                if (!responseMessageId) throw lost();
                args[3]({ conversationId: 'c1', messageId: 'u1', responseMessageId });
                args[2](`Answer ${responseMessageId}`);
            });
            lookFor.mockResolvedValue(null);
            open();
            await sendMessage();
            await again();
            await again();
            expect(told()).toMatchObject({ messageId: 'u1', replaced: [{ messageId: 'r2', text: 'Answer r2' }] });
            expect(Array.from(told().shownMessageIds)).toEqual(expect.arrayContaining(['r1', 'r2']));
            expect(card()).toMatchObject({ error: LOST });

            await again();
            expect(lookFor).toHaveBeenCalledTimes(2);
            expect(told()).toMatchObject({ messageId: 'u1', replaced: [{ messageId: 'r2', text: 'Answer r2' }] });
            expect(Array.from(told().shownMessageIds)).toEqual(expect.arrayContaining(['r1', 'r2']));
        });

        test('of a message tried again: when it first went out', async () => {
            send.mockRejectedValue(lost());
            lookFor.mockResolvedValue(null);
            open();
            await sendMessage();
            const { sentAt } = conversation.conversationBlockList[0];
            await again();
            expect(lookFor).toHaveBeenCalledTimes(2);
            expect(told().sentAt).toBe(sentAt);
            expect(told().sameWordsSentAt).toEqual([]);
            expect(told().messageId).toBeUndefined();
        });

        test('that another model of the message is still at work', async () => {
            mockConfig = [{ aiVendor: 'OPENAI', model: 'gpt-4' }, { aiVendor: 'XAI', model: 'grok' }];
            send.mockImplementationOnce(answered).mockImplementationOnce(answered)
                .mockImplementationOnce(() => new Promise(() => { })).mockRejectedValue(lost());
            lookFor.mockResolvedValue(null);
            open();
            await sendMessage();
            await again('XAI');
            await again('OPENAI');
            expect(told()).toMatchObject({ vendor: 'OPENAI', siblingsAtWork: true });
        });

        test('when the same words went out before without an answer, and only those', async () => {
            send.mockRejectedValue(lost());
            lookFor.mockResolvedValue(null);
            open();
            await sendMessage();
            const { sentAt } = conversation.conversationBlockList[0];
            await followUp('Hello');
            expect(told().sameWordsSentAt).toEqual([sentAt]);
            await followUp('Something else');
            expect(told().sameWordsSentAt).toEqual([]);
        });

        test('with its files and who sent it; the same words with another file are another message', async () => {
            send.mockRejectedValue(lost());
            lookFor.mockResolvedValue(null);
            open();
            await sendMessage();
            await followUp('Hello', 'A');
            expect(told()).toMatchObject({ customerId: 'user123', attachmentIds: ['A'], sameWordsSentAt: [] });
            const { sentAt } = conversation.conversationBlockList[1];
            await followUp('Hello', 'B');
            expect(told()).toMatchObject({ attachmentIds: ['B'], sameWordsSentAt: [] });
            await followUp('Hello', 'A');
            expect(told()).toMatchObject({ attachmentIds: ['A'], sameWordsSentAt: [sentAt] });
        });

        test('not when the same words went out before and were answered', async () => {
            send.mockImplementationOnce(answered).mockRejectedValue(lost());
            lookFor.mockResolvedValue(null);
            open();
            await sendMessage();
            await followUp('Hello');
            expect(told()).toMatchObject({ prompt: 'Hello', messageId: undefined, sameWordsSentAt: [] });
        });
    });

    describe('with several models in a new chat', () => {
        beforeEach(() => { mockConfig = [{ aiVendor: 'OPENAI', model: 'gpt-4' }, { aiVendor: 'XAI', model: 'grok' }]; });
        const answers = (chatId: string) => async (...args: any[]) => {
            args[3]({ conversationId: chatId, responseMessageId: 'r2' });
            args[2]('Hi from Grok');
        };

        test('no other model opens a second chat when the first may have opened one', async () => {
            send.mockRejectedValueOnce(lost()).mockImplementation(answers('c2'));
            lookFor.mockResolvedValue(null);
            open();
            await sendMessage();
            expect(sentTo()).toEqual([['OPENAI', '']]);
            expect(card()).toMatchObject({ isLoading: false, error: LOST });
            expect(card('XAI')).toMatchObject({ isLoading: false, error: LOST });
        });

        test.each([['ANSWER_LOST', LOST], ['SERVER_BUSY', 'The server is busy']])(
            'the others join the chat that the look finds after %s', async (code, text) => {
                send.mockRejectedValueOnce(lost(code, text)).mockImplementation(answers('c1'));
                lookFor.mockResolvedValue({ conversationId: 'c1' });
                open();
                await sendMessage();
                expect(sentTo()).toEqual([['OPENAI', ''], ['XAI', 'c1']]);
                expect(card().error).toBe(text);
                expect(card('XAI').text).toBe('Hi from Grok');
                expect(conversation.conversationId).toBe('c1');
            });

        test("the next model still starts the chat when the first was refused in the server's own words", async () => {
            send.mockRejectedValueOnce(new ServerMessageError('Bad key', 401, 'TURN_KEY_REJECTED')).mockImplementation(answers('c1'));
            open();
            await sendMessage();
            expect(sentTo()).toEqual([['OPENAI', ''], ['XAI', '']]);
            expect(card('XAI').text).toBe('Hi from Grok');
        });
    });
});
