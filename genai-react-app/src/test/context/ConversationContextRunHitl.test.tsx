import React from 'react';
import { render, act, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { ConversationProvider, useConversation, useRunHitl } from '../../context/ConversationContext';
import { answerCalls } from '../utils/answerCalls';

const mockShowToast = jest.fn();
const mockGetToken = jest.fn();
jest.mock('../../context/AuthContext', () => ({
    useAuth: () => ({
        customerId: 'user123',
        isAuthenticated: true,
        isSessionAuthenticated: true,
        getAccessTokenSilently: mockGetToken,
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

jest.mock('../../context/ToastContext', () => ({ useToast: () => ({ showToast: mockShowToast }) }));

jest.mock('../../services/generateTextStreamService');
jest.mock('../../services/reattachRunService');
jest.mock('../../services/resumeRunService');
jest.mock('../../services/conversationService');
jest.mock('../../services/cancelGenerationService');
jest.mock('../../services/generateTextService');
jest.mock('../../services/getAIUsageService');
jest.mock('../../services/createConversationTitleService');

const HitlTester = () => {
    const conv = useConversation();
    const { awaitingInputs, submitRunAnswer, stopRun } = useRunHitl();
    const keys = Object.keys(awaitingInputs);
    return (
        <div>
            <div data-testid="await-count">{keys.length}</div>
            <div data-testid="await-prompt">{keys[0] ? String((awaitingInputs[keys[0]] as any).prompt) : ''}</div>
            <button data-testid="stream-btn" onClick={() => conv.generateResponsesStream('conv-default')}>stream</button>
            <button data-testid="reply-btn" onClick={() => { if (keys[0]) submitRunAnswer(keys[0], { request_id: (awaitingInputs[keys[0]] as any).request_id, reply: 'yes' }); }}>reply</button>
            <button data-testid="stop-run-btn" onClick={() => { if (keys[0]) stopRun(keys[0]); }}>stop</button>
            <button data-testid="approve-btn" onClick={() => { if (keys[0]) submitRunAnswer(keys[0], { request_id: (awaitingInputs[keys[0]] as any).request_id, decision: 'approve' }); }}>approve</button>
        </div>
    );
};

const LoadTester = () => {
    const conv = useConversation();
    return (
        <div>
            <div data-testid="text">{conv.conversationBlockList[0]?.responseMessages[0]?.text ?? ''}</div>
            <button data-testid="load" onClick={() => conv.loadConversation('c1')}>load</button>
        </div>
    );
};

describe('ConversationContext durable-run HITL', () => {
    beforeEach(() => {
        answerCalls({ 'POST /api/v1/conversation/read': {} });
        jest.clearAllMocks();
        mockGetToken.mockResolvedValue('token');
    });

    test('an answer whose token fails is not sent, says so, and still waits', async () => {
        jest.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { generateTextStream } = require('../../services/generateTextStreamService');
        generateTextStream.mockImplementation((...args: any[]) => {
            args[3]?.({ conversationId: 'c1', messageId: 'm1', responseMessageId: 'rm1' });
            args[8]?.({ type: 'human_input', prompt: 'Approve?', run_id: 'run-1', request_id: 'NODH' });
            return new Promise(() => { /* never resolves */ });
        });
        const { resumeRun } = require('../../services/resumeRunService');
        resumeRun.mockResolvedValue(true);
        const { getByTestId } = render(
            <MemoryRouter><ConversationProvider><HitlTester /></ConversationProvider></MemoryRouter>
        );
        await act(async () => { getByTestId('stream-btn').click(); });
        await waitFor(() => expect(getByTestId('await-count')).toHaveTextContent('1'));

        mockGetToken.mockRejectedValue(new Error('Timeout'));
        await act(async () => { getByTestId('reply-btn').click(); });
        expect(resumeRun).not.toHaveBeenCalled();
        expect(mockShowToast).toHaveBeenCalledTimes(1);
        expect(getByTestId('await-count')).toHaveTextContent('1');

        mockGetToken.mockResolvedValue('token');
        await act(async () => { getByTestId('reply-btn').click(); });
        expect(resumeRun).toHaveBeenCalledTimes(1);
        await waitFor(() => expect(getByTestId('await-count')).toHaveTextContent('0'));
    });

    test('sets awaitingInputs on an "ai" frame and resumes the run on reply', async () => {
        const { generateTextStream } = require('../../services/generateTextStreamService');
        generateTextStream.mockImplementation((...args: any[]) => {
            const onMetadata = args[3];
            const onAwaitingInput = args[8];
            onMetadata?.({ conversationId: 'c1', messageId: 'm1', responseMessageId: 'rm1' });
            onAwaitingInput?.({ type: 'human_input', prompt: 'Approve?', run_id: 'run-1', request_id: 'NODH' });
            // The run is paused awaiting input — the live stream stays open.
            return new Promise(() => { /* never resolves */ });
        });
        const { resumeRun } = require('../../services/resumeRunService');
        resumeRun.mockResolvedValue(true);

        const { getByTestId } = render(
            <MemoryRouter><ConversationProvider><HitlTester /></ConversationProvider></MemoryRouter>
        );

        await act(async () => { getByTestId('stream-btn').click(); });
        await waitFor(() => expect(getByTestId('await-count')).toHaveTextContent('1'));
        expect(getByTestId('await-prompt')).toHaveTextContent('Approve?');

        await act(async () => { getByTestId('reply-btn').click(); });
        await waitFor(() =>
            expect(resumeRun).toHaveBeenCalledWith('token', 'run-1', expect.any(String), { request_id: 'NODH', reply: 'yes' })
        );
        // Delivered: the request clears, and the composer comes back.
        await waitFor(() => expect(getByTestId('await-count')).toHaveTextContent('0'));
    });

    test('a request no one answered clears when the stream ends (the run moved on without a reply)', async () => {
        const { generateTextStream } = require('../../services/generateTextStreamService');
        let endStream: () => void = () => {};
        generateTextStream.mockImplementation((...args: any[]) => {
            const onMetadata = args[3];
            const onAwaitingInput = args[8];
            onMetadata?.({ conversationId: 'c1', messageId: 'm1', responseMessageId: 'rm1' });
            onAwaitingInput?.({ type: 'approval', question: 'Send this email?', run_id: 'run-1', request_id: 'APPR:1' });
            return new Promise<void>(resolve => { endStream = resolve; });
        });

        const { getByTestId } = render(
            <MemoryRouter><ConversationProvider><HitlTester /></ConversationProvider></MemoryRouter>
        );

        await act(async () => { getByTestId('stream-btn').click(); });
        await waitFor(() => expect(getByTestId('await-count')).toHaveTextContent('1'));

        await act(async () => { endStream(); });
        await waitFor(() => expect(getByTestId('await-count')).toHaveTextContent('0'));
    });

    test.each([
        ['a failed send keeps the request open and says so', false, 1],
        ['one whose outcome the person was told keeps it open and says no more (UA-847)', null, 0],
    ])('an Approval decision names its request, and %s', async (_what, sent, toasts) => {
        const { generateTextStream } = require('../../services/generateTextStreamService');
        generateTextStream.mockImplementation((...args: any[]) => {
            args[3]?.({ conversationId: 'c1', messageId: 'm1', responseMessageId: 'rm1' });
            args[8]?.({ type: 'approval', question: 'Send this email?', request_id: 'NODA:1', run_id: 'run-1' });
            return new Promise(() => {});
        });
        const { resumeRun } = require('../../services/resumeRunService');
        resumeRun.mockResolvedValue(sent);
        const { getByTestId } = render(
            <MemoryRouter><ConversationProvider><HitlTester /></ConversationProvider></MemoryRouter>
        );
        await act(async () => { getByTestId('stream-btn').click(); });
        await waitFor(() => expect(getByTestId('await-count')).toHaveTextContent('1'));
        await act(async () => { getByTestId('approve-btn').click(); });
        await waitFor(() =>
            expect(resumeRun).toHaveBeenCalledWith('token', 'run-1', expect.any(String), { request_id: 'NODA:1', decision: 'approve' })
        );
        expect(getByTestId('await-count')).toHaveTextContent('1');
        expect(mockShowToast.mock.calls.filter(([text]) => text === "Your answer didn't reach the run. Try again.")).toHaveLength(toasts);
    });

    test('reattaches to a pending run on conversation load', async () => {
        const { getConversation } = require('../../services/conversationService');
        getConversation.mockResolvedValue({
            conversationId: 'c1',
            blocks: [{
                conversationBlockId: 'b1',
                prompt: { prompt: 'hi' },
                responseMessages: [{ messageId: 'm1', text: 'partial', isLoading: false }],
            }],
            role: 'OWNER', title: null, instructionId: null, pendingRunId: 'run-9',
        });
        const { reattachRun } = require('../../services/reattachRunService');
        reattachRun.mockImplementation((_token: any, _runId: any, _convId: any, cb: any) => {
            cb.onDelta('resumed');
            return Promise.resolve();
        });

        const { getByTestId } = render(
            <MemoryRouter><ConversationProvider><LoadTester /></ConversationProvider></MemoryRouter>
        );

        await act(async () => { getByTestId('load').click(); });
        await waitFor(() =>
            expect(reattachRun).toHaveBeenCalledWith('token', 'run-9', 'c1', expect.any(Object), 0, expect.any(AbortSignal))
        );
        await waitFor(() => expect(getByTestId('text')).toHaveTextContent('resumed'));
    });

    test('reattaches and synthesizes a placeholder when the in-flight turn has no persisted response', async () => {
        // The real reload-mid-run case: the proxy has persisted the user turn and
        // the pendingRunId, but NOT the assistant message yet (it writes that only
        // when the run finishes) — so the last block comes back with an empty
        // responseMessages array. Reattach must still fire and stream into a
        // synthesized placeholder, otherwise the block shows "No responses were
        // generated".
        const { getConversation } = require('../../services/conversationService');
        getConversation.mockResolvedValue({
            conversationId: 'c1',
            blocks: [{
                conversationBlockId: 'b1',
                prompt: { prompt: 'hi' },
                responseMessages: [],
            }],
            role: 'OWNER', title: null, instructionId: null, pendingRunId: 'run-9',
        });
        const { reattachRun } = require('../../services/reattachRunService');
        reattachRun.mockImplementation((_token: any, _runId: any, _convId: any, cb: any) => {
            cb.onDelta('recovered');
            return Promise.resolve();
        });

        const { getByTestId } = render(
            <MemoryRouter><ConversationProvider><LoadTester /></ConversationProvider></MemoryRouter>
        );
        await act(async () => { getByTestId('load').click(); });
        await waitFor(() =>
            expect(reattachRun).toHaveBeenCalledWith('token', 'run-9', 'c1', expect.any(Object), 0, expect.any(AbortSignal))
        );
        await waitFor(() => expect(getByTestId('text')).toHaveTextContent('recovered'));
    });

    test('reattaches to the backend in-flight placeholder and fills in usage/cost', async () => {
        // The proxy now surfaces an in-flight placeholder with the real,
        // deterministic responseMessageId (mapped to isLoading via inFlight). The
        // client attaches to it, streams the reply, then fetches usage by that id.
        const { getConversation } = require('../../services/conversationService');
        getConversation.mockResolvedValue({
            conversationId: 'c1',
            blocks: [{
                conversationBlockId: 'b1',
                prompt: { prompt: 'hi' },
                responseMessages: [{ messageId: 'real-rm', aiVendor: 'OPENAI', text: '', isLoading: true }],
            }],
            role: 'OWNER', title: null, instructionId: null, pendingRunId: 'run-9',
        });
        const { reattachRun } = require('../../services/reattachRunService');
        reattachRun.mockImplementation((_t: any, _r: any, _c: any, cb: any) => {
            cb.onDelta('streamed answer');
            return Promise.resolve();
        });
        const { getAIUsageActivity } = require('../../services/getAIUsageService');
        getAIUsageActivity.mockResolvedValue({ inputTokens: 11, outputTokens: 22, totalTokens: 33, costUsd: 0.01 });

        const Comp = () => {
            const c = useConversation();
            const m = c.conversationBlockList[0]?.responseMessages[0];
            return (
                <div>
                    <div data-testid="text">{m?.text ?? ''}</div>
                    <div data-testid="tokens">{m?.totalTokens ?? ''}</div>
                    <button data-testid="load" onClick={() => c.loadConversation('c1')}>load</button>
                </div>
            );
        };
        const { getByTestId } = render(
            <MemoryRouter><ConversationProvider><Comp /></ConversationProvider></MemoryRouter>
        );
        await act(async () => { getByTestId('load').click(); });
        await waitFor(() => expect(reattachRun).toHaveBeenCalledWith('token', 'run-9', 'c1', expect.any(Object), 0, expect.any(AbortSignal)));
        await waitFor(() => expect(getByTestId('text')).toHaveTextContent('streamed answer'));
        await waitFor(() => expect(getAIUsageActivity).toHaveBeenCalledWith('token', 'c1', 'real-rm'));
        await waitFor(() => expect(getByTestId('tokens')).toHaveTextContent('33'));
    });

    test('reattaches to every vendor run on a multi-vendor reload', async () => {
        // A multi-vendor turn fans out to one durable run per vendor; the proxy
        // surfaces one in-flight placeholder each (own runId), and the client must
        // reattach to ALL of them — not just the last (the original bug).
        const { getConversation } = require('../../services/conversationService');
        getConversation.mockResolvedValue({
            conversationId: 'c1',
            blocks: [{
                conversationBlockId: 'b1',
                prompt: { prompt: 'hi' },
                responseMessages: [
                    { messageId: 'rm-openai', aiVendor: 'OPENAI', text: '', isLoading: true },
                    { messageId: 'rm-claude', aiVendor: 'CLAUDE', text: '', isLoading: true },
                ],
            }],
            role: 'OWNER', title: null, instructionId: null,
            pendingRunId: 'run-openai',
            pendingRuns: [
                { messageId: 'rm-openai', runId: 'run-openai' },
                { messageId: 'rm-claude', runId: 'run-claude' },
            ],
        });
        const { reattachRun } = require('../../services/reattachRunService');
        reattachRun.mockImplementation((_t: any, runId: any, _c: any, cb: any) => {
            cb.onDelta(runId === 'run-openai' ? 'openai answer' : 'claude answer');
            return Promise.resolve();
        });
        const { getAIUsageActivity } = require('../../services/getAIUsageService');
        getAIUsageActivity.mockResolvedValue({ inputTokens: 1, outputTokens: 2, totalTokens: 3 });

        const Comp = () => {
            const c = useConversation();
            const msgs = c.conversationBlockList[0]?.responseMessages ?? [];
            return (
                <div>
                    <div data-testid="t0">{msgs[0]?.text ?? ''}</div>
                    <div data-testid="t1">{msgs[1]?.text ?? ''}</div>
                    <button data-testid="load" onClick={() => c.loadConversation('c1')}>load</button>
                </div>
            );
        };
        const { getByTestId } = render(
            <MemoryRouter><ConversationProvider><Comp /></ConversationProvider></MemoryRouter>
        );
        await act(async () => { getByTestId('load').click(); });
        await waitFor(() => expect(reattachRun).toHaveBeenCalledWith('token', 'run-openai', 'c1', expect.any(Object), 0, expect.any(AbortSignal)));
        await waitFor(() => expect(reattachRun).toHaveBeenCalledWith('token', 'run-claude', 'c1', expect.any(Object), 0, expect.any(AbortSignal)));
        await waitFor(() => expect(getByTestId('t0')).toHaveTextContent('openai answer'));
        await waitFor(() => expect(getByTestId('t1')).toHaveTextContent('claude answer'));
    });

    test('does not reattach when there is no pending run', async () => {
        const { getConversation } = require('../../services/conversationService');
        getConversation.mockResolvedValue({
            conversationId: 'c1',
            blocks: [{ conversationBlockId: 'b1', prompt: { prompt: 'hi' }, responseMessages: [{ messageId: 'm1', text: 'done', isLoading: false }] }],
            role: 'OWNER', title: null, instructionId: null, pendingRunId: null,
        });
        const { reattachRun } = require('../../services/reattachRunService');

        const { getByTestId } = render(
            <MemoryRouter><ConversationProvider><LoadTester /></ConversationProvider></MemoryRouter>
        );
        await act(async () => { getByTestId('load').click(); });
        await waitFor(() => expect(getByTestId('text')).toHaveTextContent('done'));
        expect(reattachRun).not.toHaveBeenCalled();
    });

    test('reattach applies activity / web-source / attachment / awaiting-input frames; the request clears when its stream ends', async () => {
        const { getConversation } = require('../../services/conversationService');
        getConversation.mockResolvedValue({
            conversationId: 'c1',
            blocks: [{ conversationBlockId: 'b1', prompt: { prompt: 'hi' }, responseMessages: [{ messageId: 'm1', text: '', isLoading: false }] }],
            role: 'OWNER', title: 'T', instructionId: 'i1', pendingRunId: 'run-9',
        });
        const { reattachRun } = require('../../services/reattachRunService');
        reattachRun.mockImplementation((_t: any, _r: any, _c: any, cb: any) => {
            cb.onDelta('a');
            cb.onActivity?.({ v: 2, at: 0, type: 'turn.start' });
            cb.onWebSources?.([{ index: 1, title: 't', url: 'u' }]);
            cb.onGeneratedAttachments?.([{ attachmentId: 'x', s3Key: 'k', mediaType: 'application/pdf' }]);
            cb.onAwaitingInput?.({ prompt: 'P' });
            // A paused run's stream stays open while it waits.
            return new Promise<void>(resolve => { endStream = resolve; });
        });
        let endStream: () => void = () => {};

        const Comp = () => {
            const c = useConversation();
            const { awaitingInputs } = useRunHitl();
            return (
                <div>
                    <div data-testid="txt">{c.conversationBlockList[0]?.responseMessages[0]?.text ?? ''}</div>
                    <div data-testid="aw">{Object.keys(awaitingInputs).length}</div>
                    <button data-testid="l" onClick={() => c.loadConversation('c1')}>l</button>
                </div>
            );
        };
        const { getByTestId } = render(<MemoryRouter><ConversationProvider><Comp /></ConversationProvider></MemoryRouter>);
        await act(async () => { getByTestId('l').click(); });
        await waitFor(() => expect(getByTestId('txt')).toHaveTextContent('a'));
        await waitFor(() => expect(getByTestId('aw')).toHaveTextContent('1'));
        await act(async () => { endStream(); });
        await waitFor(() => expect(getByTestId('aw')).toHaveTextContent('0'));
    });

    test('Stop ends the wait: the request clears at once', async () => {
        const { generateTextStream } = require('../../services/generateTextStreamService');
        generateTextStream.mockImplementation((...args: any[]) => {
            args[3]?.({ conversationId: 'c1', messageId: 'm1', responseMessageId: 'rm1' });
            args[8]?.({ type: 'approval', question: 'Send this email?', request_id: 'NODA:1', run_id: 'run-1' });
            return new Promise(() => {});
        });
        const { getByTestId } = render(
            <MemoryRouter><ConversationProvider><HitlTester /></ConversationProvider></MemoryRouter>
        );
        await act(async () => { getByTestId('stream-btn').click(); });
        await waitFor(() => expect(getByTestId('await-count')).toHaveTextContent('1'));
        await act(async () => { getByTestId('stop-run-btn').click(); });
        await waitFor(() => expect(getByTestId('await-count')).toHaveTextContent('0'));
    });

    test('submitRunAnswer no-ops without a run id, and keeps the request when resume fails', async () => {
        const { generateTextStream } = require('../../services/generateTextStreamService');
        const { resumeRun } = require('../../services/resumeRunService');

        // Case 1: awaiting frame WITHOUT a run_id -> submitRunAnswer returns early.
        generateTextStream.mockImplementation((...args: any[]) => {
            args[3]?.({ conversationId: 'c1', responseMessageId: 'rm1' });
            args[8]?.({ prompt: 'need input' }); // no run_id
            return new Promise(() => {});
        });
        const { getByTestId, unmount } = render(
            <MemoryRouter><ConversationProvider><HitlTester /></ConversationProvider></MemoryRouter>
        );
        await act(async () => { getByTestId('stream-btn').click(); });
        await waitFor(() => expect(getByTestId('await-count')).toHaveTextContent('1'));
        await act(async () => { getByTestId('reply-btn').click(); });
        expect(resumeRun).not.toHaveBeenCalled();
        unmount();

        // Case 2: run_id present but resume returns false -> the request stays, no throw.
        jest.clearAllMocks();
        generateTextStream.mockImplementation((...args: any[]) => {
            args[3]?.({ conversationId: 'c2', responseMessageId: 'rm2' });
            args[8]?.({ prompt: 'need input', run_id: 'run-2' });
            return new Promise(() => {});
        });
        resumeRun.mockResolvedValue(false);
        const two = render(<MemoryRouter><ConversationProvider><HitlTester /></ConversationProvider></MemoryRouter>);
        await act(async () => { two.getByTestId('stream-btn').click(); });
        await waitFor(() => expect(two.getByTestId('await-count')).toHaveTextContent('1'));
        await act(async () => { two.getByTestId('reply-btn').click(); });
        await waitFor(() => expect(resumeRun).toHaveBeenCalledWith('token', 'run-2', expect.any(String), { reply: 'yes' }));
        expect(two.getByTestId('await-count')).toHaveTextContent('1');
    });

    test('generateResponsesStream keeps partial text on a mid-stream failure', async () => {
        const { generateTextStream } = require('../../services/generateTextStreamService');
        generateTextStream.mockImplementation((...args: any[]) => {
            args[2]?.('partial ');
            args[3]?.({ conversationId: 'c1', responseMessageId: 'rm1' });
            return Promise.reject(new Error('provider exploded'));
        });
        const { getConversation } = require('../../services/conversationService');
        getConversation.mockResolvedValue(null); // recovery finds nothing

        const Comp = () => {
            const c = useConversation();
            return (
                <div>
                    <div data-testid="t">{c.conversationBlockList[0]?.responseMessages[0]?.text ?? ''}</div>
                    <button data-testid="s" onClick={() => c.generateResponsesStream('conv-default')}>s</button>
                </div>
            );
        };
        const { getByTestId } = render(<MemoryRouter><ConversationProvider><Comp /></ConversationProvider></MemoryRouter>);
        await act(async () => { getByTestId('s').click(); });
        await waitFor(() => expect(getByTestId('t')).toHaveTextContent('partial'));
    });

    test('stream fans every frame type across multiple blocks', async () => {
        const { generateTextStream } = require('../../services/generateTextStreamService');
        generateTextStream.mockImplementation((...args: any[]) => {
            const onDelta = args[2];
            const onMetadata = args[3];
            const onActivity = args[4];
            const onWebSources = args[6];
            const onGeneratedAttachments = args[7];
            onActivity?.({ v: 2, at: 0, type: 'turn.start' });
            onActivity?.({ v: 2, at: 10, type: 'step.start', id: 'n:1', kind: 'llm', node: 'n', name: 'N' });
            onWebSources?.([{ index: 1, title: 't', url: 'u' }]);
            onGeneratedAttachments?.([{ attachmentId: 'a', s3Key: 'k', mediaType: 'application/pdf' }]);
            onDelta('hello');
            onMetadata?.({ conversationId: 'c1', messageId: 'm1', responseMessageId: 'rm1' });
            onDelta(' world');
            return Promise.resolve();
        });

        const Comp = () => {
            const c = useConversation();
            return (
                <div>
                    <div data-testid="txt">{c.conversationBlockList[0]?.responseMessages[0]?.text ?? ''}</div>
                    <button data-testid="add" onClick={() => c.addNewConversationBlock()}>add</button>
                    <button data-testid="s" onClick={() => c.generateResponsesStream('conv-default')}>s</button>
                </div>
            );
        };
        const { getByTestId } = render(<MemoryRouter><ConversationProvider><Comp /></ConversationProvider></MemoryRouter>);
        await act(async () => { getByTestId('add').click(); }); // two blocks -> exercises the non-matching branch
        await act(async () => { getByTestId('s').click(); });
        await waitFor(() => expect(getByTestId('txt')).toHaveTextContent('hello world'));
    });

    test('Stop cancels the generation server-side with the client generation id', async () => {
        const { generateTextStream } = require('../../services/generateTextStreamService');
        const { cancelGeneration } = require('../../services/cancelGenerationService');
        cancelGeneration.mockResolvedValue(true);
        let sentRequest: any = null;
        generateTextStream.mockImplementation((...args: any[]) => {
            sentRequest = args[1];
            const signal: AbortSignal | undefined = args[5];
            // Hang until aborted — a Stop pressed mid-"thinking", before any
            // response headers/metadata arrive, must still cancel server-side.
            return new Promise((_, reject) => {
                const abort = () => {
                    const e: any = new Error('aborted');
                    e.name = 'AbortError';
                    reject(e);
                };
                if (signal?.aborted) abort();
                else signal?.addEventListener('abort', abort);
            });
        });

        const Comp = () => {
            const c = useConversation();
            return (
                <div>
                    <button data-testid="s" onClick={() => c.generateResponsesStream('conv-default')}>s</button>
                    <button data-testid="stop" onClick={() => c.stopGenerating('conv-default')}>stop</button>
                </div>
            );
        };
        const { getByTestId } = render(<MemoryRouter><ConversationProvider><Comp /></ConversationProvider></MemoryRouter>);
        await act(async () => { getByTestId('s').click(); });
        await waitFor(() => expect(sentRequest?.generationId).toBeTruthy());
        await act(async () => { getByTestId('stop').click(); });
        await waitFor(() => expect(cancelGeneration).toHaveBeenCalledWith('token', sentRequest.generationId));
    });

    test('conversation block + selection actions', async () => {
        const Comp = () => {
            const c = useConversation();
            return (
                <div>
                    <div data-testid="count">{c.conversationBlockList.length}</div>
                    <div data-testid="sel">{String(c.getSelectedResponseForBlock('b9'))}</div>
                    <div data-testid="ven">{JSON.stringify(c.getVendorSelectionForBlock('b9'))}</div>
                    <button data-testid="add" onClick={() => c.addNewConversationBlock('hi')}>add</button>
                    <button data-testid="addid" onClick={() => c.addNewConversationBlockWithId('bx', 'hey')}>addid</button>
                    <button data-testid="active" onClick={() => c.setActiveBlockId('b9')}>active</button>
                    <button data-testid="setsel" onClick={() => c.setSelectedResponseForBlock('b9', 'm1')}>setsel</button>
                    <button data-testid="setven" onClick={() => c.setVendorSelectionForBlock('b9', ['OPENAI'])}>setven</button>
                    <button data-testid="sys" onClick={() => c.setSystemPrompt('sp')}>sys</button>
                    <button data-testid="stop" onClick={() => c.stopGenerating('b9', 'OPENAI')}>stop</button>
                </div>
            );
        };
        const { getByTestId } = render(<MemoryRouter><ConversationProvider><Comp /></ConversationProvider></MemoryRouter>);
        await act(async () => {
            getByTestId('add').click();
            getByTestId('addid').click();
            getByTestId('active').click();
            getByTestId('setsel').click();
            getByTestId('setven').click();
            getByTestId('sys').click();
            getByTestId('stop').click();
        });
        await waitFor(() => expect(getByTestId('sel')).toHaveTextContent('m1'));
        expect(getByTestId('ven')).toHaveTextContent('OPENAI');
    });
});
