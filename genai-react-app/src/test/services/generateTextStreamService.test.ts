import { getHostRefusal } from '../../stores/hostRefusalStore';
import { generateTextStream, readNdjsonStream, repeatsOfTurn, REPLY_NOT_SAVED, StreamGenerationError, StreamTruncatedError, STOP_REASON_CANCELLED } from '../../services/generateTextStreamService';
import { fetchWithRetry } from '../../utils/apiUtils';
import { endpoints } from '../../config/endpoints';
import { HttpMethod } from '../../constants/http';
import { mockGenerateTextStreamRequest } from '../fixtures/generateText';
import { GenerateTextStreamRequest } from '../../models/generateText.models';
import { getPaygo, setPaygoCustomer } from '../../stores/paygoStore';
import { reattachRun } from '../../services/reattachRunService';
import { setPageAccount } from '../../utils/accountFetch';
import { hostToken } from '../../utils/macBridge';
import { localTime } from '../../utils/serverMessage';

// Mock dependencies
jest.mock('../../utils/apiUtils');

const mockFetchWithRetry = fetchWithRetry as jest.Mock;

describe('generateTextStreamService', () => {
    const mockToken = 'mock-auth-token';

    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('generateTextStream reads stream, calls onDelta, and calls onMetadata', async () => {
        // Arrange
        const encoder = new TextEncoder();
        const chunk1 = encoder.encode('{"t":"c","v":"Hel"}\n');
        const chunk2 = encoder.encode('{"t":"c","v":"lo"}\n');

        const mockReader = {
            read: jest.fn()
                .mockResolvedValueOnce({ done: false, value: chunk1 })
                .mockResolvedValueOnce({ done: false, value: chunk2 })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"done","status":"ok"}\n') })
                .mockResolvedValueOnce({ done: true }),
            releaseLock: jest.fn()
        };

        const mockHeaders = new Map();
        mockHeaders.set('X-Conversation-Id', 'conv-123');
        mockHeaders.set('X-Message-Id', 'msg-new');
        mockHeaders.set('X-Response-Message-Id', 'resp-new');
        mockHeaders.set('X-Ai-Vendor', 'OPENAI');

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            headers: mockHeaders,
            body: {
                getReader: () => mockReader
            }
        });

        const onDelta = jest.fn();
        const onMetadata = jest.fn();

        // Act
        await generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            onDelta,
            onMetadata
        );

        // Assert API Call
        expect(mockFetchWithRetry).toHaveBeenCalledWith(endpoints.generateTextStream, {
            method: HttpMethod.POST,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${mockToken}`,
            },
            body: JSON.stringify(mockGenerateTextStreamRequest),
            notice: false,
        });

        // Assert Metadata
        expect(onMetadata).toHaveBeenCalledWith({
            conversationId: 'conv-123',
            messageId: 'msg-new',
            responseMessageId: 'resp-new',
            aiVendor: 'OPENAI',
            inputTokens: null,
            outputTokens: null,
            totalTokens: null,
            tokensReadFromCache: null
        });

        // Assert Stream Chunks
        expect(onDelta).toHaveBeenCalledTimes(2);
        expect(onDelta).toHaveBeenNthCalledWith(1, 'Hel');
        expect(onDelta).toHaveBeenNthCalledWith(2, 'lo');

        // Assert Cleanup
        expect(mockReader.releaseLock).toHaveBeenCalled();
    });



    test('generateTextStream relays "ac" activity events in order and never into the text', async () => {
        const encoder = new TextEncoder();
        const start = { v: 2, at: 0, type: 'turn.start' };
        const stepStart = { v: 2, at: 120, type: 'step.start', id: 'g:1', kind: 'llm', node: 'g', name: 'Agent' };
        const stepEnd = {
            v: 2, at: 900, type: 'step.end', id: 'g:1', kind: 'llm', node: 'g', name: 'Agent',
            duration_ms: 780, outcome: 'answer',
        };
        const mockReader = {
            read: jest.fn()
                .mockResolvedValueOnce({ done: false, value: encoder.encode(`{"t":"ac","v":${JSON.stringify(start)}}\n`) })
                .mockResolvedValueOnce({ done: false, value: encoder.encode(`{"t":"ac","v":${JSON.stringify(stepStart)}}\n`) })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"c","v":"Answer"}\n') })
                .mockResolvedValueOnce({ done: false, value: encoder.encode(`{"t":"ac","v":${JSON.stringify(stepEnd)}}\n`) })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"done","status":"ok"}\n') })
                .mockResolvedValueOnce({ done: true }),
            releaseLock: jest.fn()
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            headers: new Map(),
            body: { getReader: () => mockReader }
        });

        const onDelta = jest.fn();
        const onActivity = jest.fn();

        await generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            onDelta,
            undefined,
            onActivity
        );

        expect(onActivity.mock.calls.map(c => c[0])).toEqual([start, stepStart, stepEnd]);
        expect(onDelta).toHaveBeenCalledTimes(1);
        expect(onDelta).toHaveBeenCalledWith('Answer');
    });

    test('generateTextStream ignores malformed and retired thinking frames', async () => {
        const encoder = new TextEncoder();
        const mockReader = {
            read: jest.fn()
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"ac","v":"not an object"}\n{"t":"ac","v":{"v":1,"type":"turn.start"}}\n') })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"ks","v":{"node":"n","status":"running"}}\n{"t":"k","v":"flat"}\n{"t":"kd","v":1200}\n') })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"done","status":"ok"}\n') })
                .mockResolvedValueOnce({ done: true }),
            releaseLock: jest.fn()
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            headers: new Map(),
            body: { getReader: () => mockReader }
        });

        const onDelta = jest.fn();
        const onActivity = jest.fn();
        await generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            onDelta,
            undefined,
            onActivity
        );

        expect(onActivity).not.toHaveBeenCalled();
        expect(onDelta).not.toHaveBeenCalled();
    });

    test('generateTextStream normalizes "ga" generated-attachment chunks into AttachmentRefs', async () => {
        const encoder = new TextEncoder();
        const gaPayload = [
            {
                artifact_id: 'abc-123',
                key: 'customers/CU1/attachments/abc-123',
                media_type: 'application/pdf',
                filename: 'report.pdf',
                size_bytes: 15417
            },
            { filename: 'no-id-so-dropped.pdf' }
        ];
        const mockReader = {
            read: jest.fn()
                .mockResolvedValueOnce({ done: false, value: encoder.encode(`{"t":"ga","v":${JSON.stringify(gaPayload)}}\n`) })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"c","v":"Your PDF is ready"}\n') })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"done","status":"ok"}\n') })
                .mockResolvedValueOnce({ done: true }),
            releaseLock: jest.fn()
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            headers: new Map(),
            body: { getReader: () => mockReader }
        });

        const onDelta = jest.fn();
        const onGeneratedAttachments = jest.fn();
        await generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            onDelta,
            undefined,
            undefined,
            undefined,
            undefined,
            onGeneratedAttachments
        );

        expect(onGeneratedAttachments).toHaveBeenCalledTimes(1);
        expect(onGeneratedAttachments).toHaveBeenCalledWith([
            {
                attachmentId: 'abc-123',
                s3Key: 'customers/CU1/attachments/abc-123',
                mediaType: 'application/pdf',
                filename: 'report.pdf',
                sizeBytes: 15417
            }
        ]);
        // Attachment chunks never leak into the answer text
        expect(onDelta).toHaveBeenCalledTimes(1);
        expect(onDelta).toHaveBeenCalledWith('Your PDF is ready');
    });

    test('generateTextStream throws error on non-ok response', async () => {
        mockFetchWithRetry.mockResolvedValue({
            ok: false,
            status: 400,
            statusText: 'Bad Request'
        });

        await expect(generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            jest.fn()
        )).rejects.toThrow('Text generation failed: 400 Bad Request');
    });

    test('generateTextStream shows a content-rules refusal as written, without a status code', async () => {
        mockFetchWithRetry.mockResolvedValue({
            ok: false,
            status: 422,
            statusText: 'Unprocessable Entity',
            text: jest.fn().mockResolvedValue('{"error":"This can\'t be posted.","code":"MESSAGE_CONTENT_BLOCKED"}')
        });

        await expect(generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            jest.fn()
        )).rejects.toThrow(/^This can't be posted because it contains language that breaks our content rules\.$/);
    });

    test('generateTextStream says what to do with a message that is too long, without a status code', async () => {
        mockFetchWithRetry.mockResolvedValue({
            ok: false,
            status: 400,
            statusText: 'Bad Request',
            text: jest.fn().mockResolvedValue('{"error":"Too long.","code":"GENERATION_MESSAGE_TOO_LONG"}')
        });

        await expect(generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            jest.fn()
        )).rejects.toMatchObject({
            message: 'This message is too long. Shorten it, or attach the text as a file.',
            code: 'GENERATION_MESSAGE_TOO_LONG',
        });
    });

    test('generateTextStream shows a FREE limit as written, with the reset in local time, and remembers it', async () => {
        const resetsAt = '2026-12-17T00:00:00Z';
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

        const error = await generateTextStream(mockToken, mockGenerateTextStreamRequest as GenerateTextStreamRequest, jest.fn())
            .catch((e: Error) => e);

        expect((error as Error).message).toBe(`You've reached the free plan's usage limit. It resets at ${localTime(resetsAt)}.`);
        expect(getPaygo().refusal).toEqual({ code: 'LIMIT_REACHED', params: { cap: 'daily_usd', resetsAt } });
    });

    test('generateTextStream shows NO_PLATFORM_KEY as written, and a later turn that gets through forgets it', async () => {
        mockFetchWithRetry.mockResolvedValueOnce({
            ok: false,
            status: 503,
            statusText: 'Service Unavailable',
            text: jest.fn().mockResolvedValue('{"error":"No AI provider","code":"NO_PLATFORM_KEY"}'),
        });

        await expect(generateTextStream(mockToken, mockGenerateTextStreamRequest as GenerateTextStreamRequest, jest.fn()))
            .rejects.toThrow(/^No AI provider is available for this request right now\. Try again later\.$/);
        expect(getPaygo().refusal?.code).toBe('NO_PLATFORM_KEY');

        const encoder = new TextEncoder();
        const read = jest.fn()
            .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"done","status":"ok"}\n') })
            .mockResolvedValueOnce({ done: true });
        mockFetchWithRetry.mockResolvedValueOnce({
            ok: true,
            headers: new Map(),
            body: { getReader: () => ({ read, releaseLock: jest.fn() }) },
        });
        await generateTextStream(mockToken, mockGenerateTextStreamRequest as GenerateTextStreamRequest, jest.fn());

        expect(getPaygo().refusal).toBeNull();
    });

    test('generateTextStream surfaces the error reason from a JSON error body', async () => {
        mockFetchWithRetry.mockResolvedValue({
            ok: false,
            status: 500,
            statusText: 'Internal Server Error',
            text: jest.fn().mockResolvedValue('{"error":"API key not found for vendor: CLAUDE"}')
        });

        await expect(generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            jest.fn()
        )).rejects.toThrow('API key not found for vendor: CLAUDE (HTTP 500)');
    });

    test('generateTextStream keeps streamed deltas and throws on a mid-stream [Error:] line', async () => {
        const encoder = new TextEncoder();
        const mockReader = {
            read: jest.fn()
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"c","v":"partial "}\n') })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('\n\n[Error: Rate limit exceeded]\n') })
                .mockResolvedValueOnce({ done: true }),
            releaseLock: jest.fn()
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            headers: new Map(),
            body: { getReader: () => mockReader }
        });

        const onDelta = jest.fn();
        const error = await generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            onDelta
        ).catch(e => e);

        // The server's own report of a failure, not a lost connection
        expect(error).toBeInstanceOf(StreamGenerationError);
        expect(error.message).toBe('Rate limit exceeded');

        // The text streamed before the failure was still delivered
        expect(onDelta).toHaveBeenCalledWith('partial ');
        expect(onDelta).not.toHaveBeenCalledWith(expect.stringContaining('[Error:'));
        expect(mockReader.releaseLock).toHaveBeenCalled();
    });

    test('generateTextStream throws the vendor reason on a structured "err" chunk', async () => {
        const encoder = new TextEncoder();
        const reason = 'Rate limit or quota exceeded (gemini): You exceeded your current quota, limit: 20';
        const mockReader = {
            read: jest.fn()
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"c","v":"partial "}\n') })
                .mockResolvedValueOnce({ done: false, value: encoder.encode(`${JSON.stringify({ t: 'err', v: reason })}\n`) })
                .mockResolvedValueOnce({ done: true }),
            releaseLock: jest.fn()
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            headers: new Map(),
            body: { getReader: () => mockReader }
        });

        const onDelta = jest.fn();
        await expect(generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            onDelta
        )).rejects.toThrow(reason);

        // Partial text delivered; the error payload never leaks into the text
        expect(onDelta).toHaveBeenCalledWith('partial ');
        expect(onDelta).not.toHaveBeenCalledWith(expect.stringContaining('quota'));
        expect(mockReader.releaseLock).toHaveBeenCalled();
    });

    test('generateTextStream throws error if response body is missing', async () => {
        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            headers: new Map(),
            body: null // No body
        });

        await expect(generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            jest.fn()
        )).rejects.toThrow('Response body is not readable');
    });

    test('generateTextStream handles stream errors', async () => {
        const mockReader = {
            read: jest.fn().mockRejectedValue(new Error('Stream Error')),
            releaseLock: jest.fn()
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            headers: new Map(),
            body: {
                getReader: () => mockReader
            }
        });

        await expect(generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            jest.fn()
        )).rejects.toThrow('Stream Error');

        expect(mockReader.releaseLock).toHaveBeenCalled();
    });

    test('generateTextStream throws when response is not ok', async () => {
        mockFetchWithRetry.mockResolvedValue({
            ok: false,
            status: 401,
            statusText: 'Unauthorized',
        });

        await expect(generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            jest.fn()
        )).rejects.toThrow('Session expired');
    });

    const refused = (status: number, statusText: string, body = '') => ({
        ok: false,
        status,
        statusText,
        text: jest.fn().mockResolvedValue(body),
        clone: () => ({ json: async () => JSON.parse(body) }),
    });

    test("generateTextStream shows a 403 that names a code as the server's refusal, in the app's wording, without ending the session", async () => {
        mockFetchWithRetry.mockResolvedValue(refused(403, 'Forbidden', JSON.stringify({
            error: 'You can read this chat but not add to it.',
            code: 'CONVERSATION_WRITE_FORBIDDEN',
            params: { customerId: 'c-1', conversationId: 'conv-1' },
        })));

        const error = await generateTextStream(mockToken, mockGenerateTextStreamRequest as GenerateTextStreamRequest, jest.fn())
            .catch((e: any) => e);

        expect(error.message).toBe('You can read this chat but not add to it. (HTTP 403)');
        expect(error.error).toBeUndefined();
    });

    test.each([
        ['LOGIN_REQUIRED', 'llm-steps', 'Sign in to use agents with LLM steps.'],
        ['OFFLINE', 'chat', "Unbiase AI can't be reached right now, and Chat needs it."],
    ])("generateTextStream shows the host's 401 %s as its text, without ending the session", async (code, feature, text) => {
        mockFetchWithRetry.mockResolvedValue(refused(401, 'Unauthorized', JSON.stringify({ error: code, code, params: { feature } })));

        const error = await generateTextStream(mockToken, mockGenerateTextStreamRequest as GenerateTextStreamRequest, jest.fn())
            .catch((e: any) => e);

        expect(error.message).toBe(text);
        expect(error.error).toBeUndefined();
    });

    test.each([
        ['a 403 with no body', refused(403, 'Forbidden')],
        ['a 403 whose body names no code', refused(403, 'Forbidden', '{"error":"Forbidden"}')],
        ['a 401 that names a code', refused(401, 'Unauthorized', '{"error":"x","code":"CONVERSATION_WRITE_FORBIDDEN"}')],
    ])('generateTextStream treats %s as an ended session', async (_case, response) => {
        mockFetchWithRetry.mockResolvedValue(response);

        const error = await generateTextStream(mockToken, mockGenerateTextStreamRequest as GenerateTextStreamRequest, jest.fn())
            .catch((e: any) => e);

        expect(error.message).toBe('Session expired');
        expect(error.error).toBe('login_required');
    });

    test('generateTextStream surfaces an "ai" awaiting_input frame via onAwaitingInput', async () => {
        const encoder = new TextEncoder();
        const payload = { type: 'human_input', node: 'HITL', prompt: 'Approve?', run_id: 'r1' };
        const mockReader = {
            read: jest.fn()
                .mockResolvedValueOnce({ done: false, value: encoder.encode(`{"t":"ai","v":${JSON.stringify(payload)}}\n`) })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"c","v":"resumed"}\n') })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"done","status":"ok"}\n') })
                .mockResolvedValueOnce({ done: true }),
            releaseLock: jest.fn(),
        };
        mockFetchWithRetry.mockResolvedValue({ ok: true, headers: new Map(), body: { getReader: () => mockReader } });

        const onDelta = jest.fn();
        const onAwaitingInput = jest.fn();
        await generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            onDelta,
            undefined, undefined, undefined, undefined, undefined,
            onAwaitingInput
        );

        expect(onAwaitingInput).toHaveBeenCalledWith(payload);
        // Content after the pause still flows through as normal text
        expect(onDelta).toHaveBeenCalledWith('resumed');
    });

    test('generateTextStream surfaces a "cr" content-reset frame between tool rounds', async () => {
        // A tool-calling round streams a preamble, then "cr" says discard it —
        // only the final round's text is the answer.
        const encoder = new TextEncoder();
        const mockReader = {
            read: jest.fn()
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"c","v":"Let me search."}\n') })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"cr"}\n') })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"c","v":"The answer is 9."}\n') })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"done","status":"ok"}\n') })
                .mockResolvedValueOnce({ done: true }),
            releaseLock: jest.fn(),
        };
        mockFetchWithRetry.mockResolvedValue({ ok: true, headers: new Map(), body: { getReader: () => mockReader } });

        const seen: string[] = [];
        let text = '';
        const onDelta = jest.fn((c: string) => { text += c; seen.push(`delta:${c}`); });
        const onContentReset = jest.fn(() => { text = ''; seen.push('reset'); });
        await generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            onDelta,
            undefined, undefined, undefined, undefined, undefined,
            undefined,
            onContentReset
        );

        expect(onContentReset).toHaveBeenCalledTimes(1);
        // The reset arrived between the preamble and the final answer
        expect(seen).toEqual(['delta:Let me search.', 'reset', 'delta:The answer is 9.']);
        expect(text).toBe('The answer is 9.');
    });

    test('generateTextStream throws StreamGenerationError on a done:error terminal frame', async () => {
        const encoder = new TextEncoder();
        const mockReader = {
            read: jest.fn()
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"c","v":"partial "}\n') })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"done","status":"error","m":"Connection to the retrieval server was lost mid-response."}\n') })
                .mockResolvedValueOnce({ done: true }),
            releaseLock: jest.fn()
        };
        mockFetchWithRetry.mockResolvedValue({ ok: true, headers: new Map(), body: { getReader: () => mockReader } });

        const onDelta = jest.fn();
        await expect(generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            onDelta
        )).rejects.toThrow(StreamGenerationError);
        expect(onDelta).toHaveBeenCalledWith('partial ');
    });

    test('generateTextStream reports a done:cancelled terminal frame as the cancelled stop reason', async () => {
        const encoder = new TextEncoder();
        const mockReader = {
            read: jest.fn()
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"c","v":"partial "}\n') })
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"done","status":"cancelled"}\n') })
                .mockResolvedValueOnce({ done: true }),
            releaseLock: jest.fn()
        };
        mockFetchWithRetry.mockResolvedValue({ ok: true, headers: new Map(), body: { getReader: () => mockReader } });

        const onStopReason = jest.fn();
        await generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            jest.fn(),
            undefined, undefined, undefined, undefined, undefined,
            undefined, undefined,
            onStopReason
        );

        expect(onStopReason).toHaveBeenCalledWith(STOP_REASON_CANCELLED);
    });

    test('generateTextStream throws StreamTruncatedError when the body closes with no done frame', async () => {
        const encoder = new TextEncoder();
        const mockReader = {
            read: jest.fn()
                .mockResolvedValueOnce({ done: false, value: encoder.encode('{"t":"c","v":"partial "}\n') })
                // Connection dropped: no "done" frame, just end of stream.
                .mockResolvedValueOnce({ done: true }),
            releaseLock: jest.fn()
        };
        mockFetchWithRetry.mockResolvedValue({ ok: true, headers: new Map(), body: { getReader: () => mockReader } });

        const onDelta = jest.fn();
        await expect(generateTextStream(
            mockToken,
            mockGenerateTextStreamRequest as GenerateTextStreamRequest,
            onDelta
        )).rejects.toThrow(StreamTruncatedError);
        expect(onDelta).toHaveBeenCalledWith('partial ');
    });
});
// Trigger coverage run
// Trigger coverage run

describe('repeatsOfTurn (UA-851, UA-855)', () => {
    const ours = 'https://api.example.com/generate', mac = 'app://local/generate';

    test('our server knows a repeat by its id, so a turn with one is sent again after any failure', () => {
        expect(repeatsOfTurn(ours, { generationId: 'g1', conversationId: '' })).toEqual({ safeToRepeat: 'turn' });
        expect(repeatsOfTurn(ours, { generationId: 'g1', conversationId: 'c1' })).toEqual({ safeToRepeat: 'turn' });
    });

    test('any other turn only when nothing was done of it: a busy engine has opened the chat of a first message', () => {
        for (const [url, generationId] of [[mac, 'g1'], [ours, undefined]] as const) {
            expect(repeatsOfTurn(url, { generationId, conversationId: '' })).toEqual({ retryOn: [429] });
            expect(repeatsOfTurn(url, { generationId, conversationId: 'c1' })).toEqual({});
            expect(repeatsOfTurn(url, { generationId, conversationId: '', testRun: true })).toEqual({});
        }
    });

    test('a turn is sent with them', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: false, status: 503, headers: new Map(), text: async () => '{"code":"SERVER_BUSY"}' });
        const request = { ...mockGenerateTextStreamRequest, conversationId: '', generationId: undefined } as GenerateTextStreamRequest;
        await expect(generateTextStream('token', request, jest.fn())).rejects.toMatchObject({ code: 'SERVER_BUSY' });
        expect(mockFetchWithRetry.mock.calls.pop()[1]).toMatchObject({ retryOn: [429], notice: false });
    });
});

describe('readNdjsonStream, when the reply is stopped (UA-479)', () => {
    /** A body whose next read rejects the way fetch does once its controller is aborted. */
    const bodyThatRejects = (error: unknown) => {
        const read = jest.fn()
            .mockResolvedValueOnce({ done: false, value: new TextEncoder().encode('{"t":"c","v":"Hel"}\n') })
            .mockRejectedValueOnce(error);
        return { body: { getReader: () => ({ read, releaseLock: jest.fn() }) } } as unknown as Response;
    };

    let consoleError: jest.SpyInstance;
    beforeEach(() => {
        consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    });
    afterEach(() => consoleError.mockRestore());

    test('an aborted read is passed on without a console.error, so Stop makes no Sentry event', async () => {
        const abort = new DOMException('signal is aborted without reason', 'AbortError');
        const onDelta = jest.fn();
        await expect(readNdjsonStream(bodyThatRejects(abort), { onDelta })).rejects.toBe(abort);
        expect(onDelta).toHaveBeenCalledWith('Hel');
        expect(consoleError).not.toHaveBeenCalled();
    });

    test('any other read error is still logged and passed on', async () => {
        const failure = new TypeError('network error');
        await expect(readNdjsonStream(bodyThatRejects(failure), { onDelta: jest.fn() })).rejects.toBe(failure);
        expect(consoleError).toHaveBeenCalledWith('Error reading stream', failure);
    });
});

describe('readNdjsonStream, resuming a durable run', () => {
    const responseOf = (lines: string[]) => {
        const encoder = new TextEncoder();
        const read = jest.fn();
        lines.forEach(line => read.mockResolvedValueOnce({ done: false, value: encoder.encode(line + '\n') }));
        read.mockResolvedValueOnce({ done: true });
        return { body: { getReader: () => ({ read, releaseLock: jest.fn() }) } } as unknown as Response;
    };

    test('the run frame names the run and its clock', async () => {
        const onRun = jest.fn();
        const onSeq = jest.fn();
        await readNdjsonStream(responseOf([
            '{"t":"run","v":"run_1","s":4,"ms":41250}',
            '{"t":"done","status":"ok","s":4}',
        ]), { onDelta: jest.fn(), onRun, onSeq });
        expect(onRun).toHaveBeenCalledWith('run_1', 41250);
        expect(onSeq).toHaveBeenCalledWith(4);
    });

    test('each frame commits its seq after it is applied', async () => {
        const order: string[] = [];
        await readNdjsonStream(responseOf([
            '{"t":"c","v":"Hel","s":5}',
            '{"t":"c","v":"lo","s":6}',
            '{"t":"done","status":"ok","s":6}',
        ]), { onDelta: c => order.push(c), onSeq: s => order.push(`s${s}`) });
        expect(order).toEqual(['Hel', 's5', 'lo', 's6', 's6']);
    });

    test('an error frame does not commit its seq', async () => {
        const onSeq = jest.fn();
        await expect(readNdjsonStream(responseOf(['{"t":"err","v":"quota","s":9}']), { onDelta: jest.fn(), onSeq }))
            .rejects.toBeInstanceOf(StreamGenerationError);
        expect(onSeq).not.toHaveBeenCalled();
    });

    test("an error frame's code shows the app's wording, the vendor's words after it", async () => {
        const frame = '{"t":"err","v":"x","c":"TURN_RATE_LIMIT","p":{"provider":"openai"},"d":"slow down"}';
        await expect(readNdjsonStream(responseOf([frame]), { onDelta: jest.fn() }))
            .rejects.toThrow(/^Rate limit or quota exceeded \(openai\): slow down$/);
    });

    test("a failed step's and branch's errors show in the app's wording by their code", async () => {
        const onActivity = jest.fn();
        await readNdjsonStream(responseOf([
            '{"t":"ac","v":{"v":2,"at":900,"type":"step.end","id":"a","kind":"llm","node":"a","name":"A","error":"x","error_code":"TURN_RATE_LIMIT","error_params":{"provider":"openai"},"error_detail":"slow down"}}',
            '{"t":"ac","v":{"v":2,"at":950,"type":"step.branch","node":"each","name":"Each","branch":1,"label":"B","status":"failed","duration_ms":5,"error":"Something new","error_code":"NOT_A_CODE_YET"}}',
            '{"t":"done","status":"ok"}',
        ]), { onDelta: jest.fn(), onActivity });
        expect(onActivity.mock.calls.map(([event]) => event.error)).toEqual([
            'Rate limit or quota exceeded (openai): slow down',
            'Something new',
        ]);
    });

    test('a PAYGO refusal in a durable run shows in place of the reply and is remembered', async () => {
        const frame = '{"t":"err","v":"x","c":"NO_PLATFORM_KEY"}';
        await expect(readNdjsonStream(responseOf([frame]), { onDelta: jest.fn() }))
            .rejects.toThrow(/^No AI provider is available for this request right now\. Try again later\.$/);
        expect(getPaygo().refusal).toEqual({ code: 'NO_PLATFORM_KEY', params: null });
    });

    test("a failed done frame's code shows the app's wording", async () => {
        const frame = '{"t":"done","status":"error","m":"x","c":"TURN_CONNECTION_LOST"}';
        await expect(readNdjsonStream(responseOf([frame]), { onDelta: jest.fn() }))
            .rejects.toThrow(/^Connection to the retrieval server was lost mid-response\.$/);
    });

    test("a reply that couldn't be saved says so by its code, after the whole text", async () => {
        const onDelta = jest.fn();
        const frames = ['{"t":"c","v":"The whole answer.","s":1}', '{"t":"done","status":"error","m":"x","c":"TURN_REPLY_NOT_SAVED","s":2}'];
        await expect(readNdjsonStream(responseOf(frames), { onDelta })).rejects.toMatchObject({
            code: REPLY_NOT_SAVED,
            message: "This response may not be saved. Copy it if you want to keep it: it might not be here the next time you open this chat.",
        });
        expect(onDelta.mock.calls).toEqual([['The whole answer.']]);
    });

    test.each([
        ['has the number of its last event', ',"s":0', 0],
        ['has none when nothing of the run came', '', undefined],
    ])("the end of a reply that couldn't be saved %s", async (_, s, seq) => {
        const error = await readNdjsonStream(responseOf([`{"t":"done","status":"error","m":"x","c":"TURN_REPLY_NOT_SAVED"${s}}`]), { onDelta: jest.fn() })
            .catch(e => e);
        expect(error.code).toBe(REPLY_NOT_SAVED);
        expect(error.seq).toBe(seq);
    });

    test('an unreachable model provider shows on the reply, in the app\'s words, and is no notice (UA-625)', async () => {
        const frame = '{"t":"done","status":"error","m":"x","c":"VENDOR_UNREACHABLE"}';
        await expect(readNdjsonStream(responseOf([frame]), { onDelta: jest.fn() }))
            .rejects.toThrow(/^Your model provider couldn't be reached\. Check the connection and try again\.$/);
        expect(getHostRefusal()).toBeNull();
    });

    test("the host's refusal in a done frame names the feature in the app's words, never the code", async () => {
        const frame = '{"t":"done","status":"error","m":"LOGIN_REQUIRED","c":"LOGIN_REQUIRED","p":{"feature":"llm-steps"}}';
        await expect(readNdjsonStream(responseOf([frame]), { onDelta: jest.fn() }))
            .rejects.toThrow(/^Sign in to use agents with LLM steps\.$/);
        const offline = '{"t":"err","v":"OFFLINE","c":"OFFLINE","p":{"feature":"web-search"}}';
        await expect(readNdjsonStream(responseOf([offline]), { onDelta: jest.fn() }))
            .rejects.toThrow(/^Unbiase AI can't be reached right now, and web search needs it\.$/);
    });
});

describe('a FREE limit that a turn is refused with after its account has left the page (UA-852)', () => {
    const A = hostToken('cust-a');
    const LIMIT = { error: 'x', code: 'LIMIT_REACHED', params: { cap: 'daily_usd', resetsAt: '2027-01-01T00:00:00Z' } };
    const refusedAtOnce = () => ({ ok: false, status: 429, statusText: 'Too Many Requests', text: jest.fn().mockResolvedValue(JSON.stringify(LIMIT)) });
    const refusedMidStream = (frame: object) => () => ({
        ok: true,
        status: 200,
        headers: new Map(),
        body: { getReader: () => ({ read: jest.fn().mockResolvedValueOnce({ done: false, value: new TextEncoder().encode(`${JSON.stringify(frame)}\n`) }), releaseLock: jest.fn() }) },
    });
    const turn = () => generateTextStream(A, mockGenerateTextStreamRequest as GenerateTextStreamRequest, jest.fn());
    const reattach = () => reattachRun(A, 'run_1', 'c1', { onDelta: jest.fn() });

    beforeEach(() => setPaygoCustomer('cust-b'));
    afterEach(() => {
        setPageAccount(undefined);
        setPaygoCustomer(null);
    });

    test.each<[string, () => object, () => Promise<unknown>]>([
        ['at once', refusedAtOnce, turn],
        ['while it streams', refusedMidStream({ t: 'err', v: 'x', c: LIMIT.code, p: LIMIT.params }), turn],
        ['at its end', refusedMidStream({ t: 'done', status: 'error', m: 'x', c: LIMIT.code, p: LIMIT.params }), turn],
        ['in a run that was picked up again', refusedMidStream({ t: 'err', v: 'x', c: LIMIT.code, p: LIMIT.params }), reattach],
    ])("%s isn't the next account's, and is its own while it is on the page", async (_when, answer, call) => {
        for (const [onPage, remembered] of [[hostToken('cust-b'), null], [A, 'LIMIT_REACHED']] as const) {
            setPageAccount(onPage);
            mockFetchWithRetry.mockResolvedValue(answer());
            await expect(call()).rejects.toThrow(/^You've reached the free plan's usage limit\./);
            expect(getPaygo().refusal?.code ?? null).toBe(remembered);
        }
    });
});
