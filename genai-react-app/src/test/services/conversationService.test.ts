import {
    getConversation,
    shareConversation,
    unshareConversation,
    getConversationSharedUsers,
} from '../../services/conversationService';
import { fetchWithRetry } from '../../utils/apiUtils';
import { config } from '../../config/env';
import { AIVendor } from '../../constants/vendors';
import { endpoints } from '../../config/endpoints';

// Mock dependencies
jest.mock('../../utils/apiUtils');

const mockFetchWithRetry = fetchWithRetry as jest.Mock;

describe('conversationService', () => {
    const mockToken = 'mock-token';
    const mockConversationId = 'conv-123';
    const mockUrl = `${config.backend.baseUrl}/api/v1/chat?conversationId=${mockConversationId}&limit=50`;

    beforeEach(() => {
        jest.clearAllMocks();
    });

    test('getConversation returns mapped conversation data on success', async () => {
        // Arrange
        const mockBackendResponse = {
            promptAndResponseList: [
                {
                    prompt: { instructionId: '', instructionVersion: '', prompt: 'Hello' },
                    responses: [{
                        text: 'World',
                        aiVendor: 'OPENAI',
                        conversationId: mockConversationId,
                        messageId: 'msg-1'
                    }]
                },
                {
                    prompt: { instructionId: '', instructionVersion: '', prompt: 'Question' },
                    responses: [{
                        text: 'Answer',
                        aiVendor: 'CLAUDE',
                        conversationId: mockConversationId,
                        messageId: 'msg-2'
                    }]
                }
            ]
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue(mockBackendResponse)
        });

        // Act
        const result = await getConversation(mockToken, mockConversationId);

        // Assert
        expect(mockFetchWithRetry).toHaveBeenCalledWith(mockUrl, {
            method: 'GET',
            headers: {
                'Authorization': `Bearer ${mockToken}`,
                'Content-Type': 'application/json',
            },
        });

        expect(result).not.toBeNull();
        expect(result?.conversationId).toBe(mockConversationId);
        expect(result?.blocks).toHaveLength(2);

        // Verify mapping of first block
        expect(result?.blocks[0].prompt).toBe('Hello');
        expect(result?.blocks[0].responseMessages).toHaveLength(1);
        expect(result?.blocks[0].responseMessages[0].text).toBe('World');
        expect(result?.blocks[0].responseMessages[0].aiVendor).toBe(AIVendor.OPENAI);
        expect(result?.blocks[0].conversationBlockId).toBe('block-msg-1'); // From logic

        // Verify mapping of second block
        expect(result?.blocks[1].prompt).toBe('Question');
        expect(result?.blocks[1].responseMessages[0].aiVendor).toBe(AIVendor.CLAUDE); // Although backend string "CLAUDE" needs to match enum if mapped correctly or cast
    });

    test('getConversation maps the per-message sender onto blocks', async () => {
        const mockBackendResponse = {
            promptAndResponseList: [
                {
                    prompt: { instructionId: '', instructionVersion: '', prompt: 'From the owner' },
                    responses: [{ text: 'Hi', aiVendor: 'OPENAI', conversationId: mockConversationId, messageId: 'msg-1' }],
                    sender: { customerId: 'cust-owner', name: 'Owner Name', picture: 'https://pics/owner.png' }
                },
                {
                    // Older server / legacy record: no sender field
                    prompt: { instructionId: '', instructionVersion: '', prompt: 'No sender' },
                    responses: [{ text: 'Ok', aiVendor: 'OPENAI', conversationId: mockConversationId, messageId: 'msg-2' }]
                }
            ]
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue(mockBackendResponse)
        });

        const result = await getConversation(mockToken, mockConversationId);

        expect(result?.blocks[0].sender).toEqual({
            customerId: 'cust-owner',
            name: 'Owner Name',
            picture: 'https://pics/owner.png'
        });
        expect(result?.blocks[1].sender).toBeUndefined();
    });

    test('getConversation handles missing response text gracefully', async () => {
        // Arrange: One valid item, one incomplete item
        const mockBackendResponse = {
            promptAndResponseList: [
                {
                    prompt: { instructionId: '', instructionVersion: '', prompt: 'Valid' },
                    responses: [{ text: null, aiVendor: null, conversationId: null, messageId: null }]
                }
            ]
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue(mockBackendResponse)
        });

        // Act
        const result = await getConversation(mockToken, mockConversationId);

        // Assert
        expect(result?.blocks).toHaveLength(1);
        expect(result?.blocks[0].prompt).toBe('Valid');
        expect(result?.blocks[0].responseMessages).toHaveLength(0); // Should be empty
    });

    test('getConversation keeps a reply stopped before any text, with its stop reason', async () => {
        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue({
                promptAndResponseList: [{
                    prompt: { instructionId: '', instructionVersion: '', prompt: 'Write an essay' },
                    responses: [{ text: '', aiVendor: 'OPENAI', conversationId: 'c1', messageId: 'rm1', stopReason: 'cancelled' }],
                }],
            }),
        });

        const result = await getConversation(mockToken, mockConversationId);

        expect(result?.blocks[0].responseMessages).toEqual([
            expect.objectContaining({ messageId: 'rm1', text: '', stopReason: 'cancelled', isLoading: false }),
        ]);
    });

    test('getConversation keeps a reply that failed with no text, with its error in the app\'s wording', async () => {
        const codingStart = { v: 2, at: 100, type: 'step.start', id: 'code:1', kind: 'coding', node: 'code', name: 'Fix the build' };
        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue({
                promptAndResponseList: [{
                    prompt: { instructionId: '', instructionVersion: '', prompt: 'Fix the build' },
                    responses: [
                        {
                            text: '', aiVendor: 'OPENAI', conversationId: 'c1', messageId: 'rm1', activity: [codingStart],
                            error: { error: 'The coding agent was stopped on the Mac.', code: 'CODING_AGENT_STOPPED' },
                        },
                        {
                            text: 'Half an answ', aiVendor: 'XAI', conversationId: 'c1', messageId: 'rm2',
                            error: { error: 'Something new went wrong.', code: 'NOT_A_CODE_YET', detail: '502 upstream' },
                        },
                    ],
                }],
            }),
        });

        const result = await getConversation(mockToken, mockConversationId);

        const [stopped, partial] = result!.blocks[0].responseMessages;
        expect(stopped).toEqual(expect.objectContaining({
            messageId: 'rm1', text: '', error: 'The coding agent was stopped on the Mac.', isLoading: false,
        }));
        expect(stopped.activity).toHaveLength(1);
        // A code this app doesn't know keeps the server's English
        expect(partial).toEqual(expect.objectContaining({ messageId: 'rm2', text: 'Half an answ', error: 'Something new went wrong.' }));
    });

    test('getConversation gives a reply that did not fail no error', async () => {
        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue({
                promptAndResponseList: [{
                    prompt: { instructionId: '', instructionVersion: '', prompt: 'Hi' },
                    responses: [{ text: 'Hello', aiVendor: 'OPENAI', conversationId: 'c1', messageId: 'rm1' }],
                }],
            }),
        });

        const result = await getConversation(mockToken, mockConversationId);

        expect(result!.blocks[0].responseMessages[0]).not.toHaveProperty('error');
    });

    test("getConversation keeps a reply's split by model, and none for a reply on one model", async () => {
        const split = [
            { aiVendor: 'OPENAI', model: 'gpt-5.4-nano', inputTokens: 900, outputTokens: 120, tokensReadFromCache: 300, costUsd: 0.0004 },
            { aiVendor: 'xai', model: 'grok-4.3', inputTokens: 1000, outputTokens: 178, costUsd: 0.0007 },
        ];
        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue({
                promptAndResponseList: [{
                    prompt: { instructionId: '', instructionVersion: '', prompt: 'Hi' },
                    responses: [
                        { text: 'Hello', aiVendor: 'OPENAI', conversationId: 'c1', messageId: 'rm1', costUsd: 0.0011, usageByModel: split },
                        { text: 'Hi', aiVendor: 'CLAUDE', conversationId: 'c1', messageId: 'rm2', costUsd: 0.002 },
                    ],
                }],
            }),
        });

        const result = await getConversation(mockToken, mockConversationId);

        const [multi, single] = result!.blocks[0].responseMessages;
        expect(multi).toEqual(expect.objectContaining({ costUsd: 0.0011, usageByModel: split }));
        expect(single).toEqual(expect.objectContaining({ costUsd: 0.002, usageByModel: null }));
    });

    test("getConversation shows a saved reply's failed step in the app's wording by its code", async () => {
        const failedStep = {
            v: 2, at: 900, type: 'step.end', id: 'a', kind: 'llm', node: 'a', name: 'A', error: 'x',
            error_code: 'TURN_CONNECTION_LOST',
        };
        const newStep = { ...failedStep, id: 'b', node: 'b', error: 'Something new', error_code: 'NOT_A_CODE_YET' };
        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue({
                promptAndResponseList: [{
                    prompt: { instructionId: '', instructionVersion: '', prompt: 'Hi' },
                    responses: [{ text: 'Partial', aiVendor: 'OPENAI', conversationId: 'c1', messageId: 'rm1', activity: [failedStep, newStep] }],
                }],
            }),
        });

        const result = await getConversation(mockToken, mockConversationId);

        expect(result?.blocks[0].responseMessages[0].activity?.map(e => ('error' in e ? e.error : null))).toEqual([
            'Connection to the retrieval server was lost mid-response.',
            'Something new',
        ]);
    });

    test('getConversation throws error on non-ok response', async () => {
        // Arrange
        mockFetchWithRetry.mockResolvedValue({
            ok: false,
            status: 404,
            statusText: 'Not Found'
        });

        // Act & Assert
        await expect(getConversation(mockToken, mockConversationId))
            .rejects.toThrow('Failed to fetch conversation: 404 Not Found');
    });

    test('getConversation attaches status to thrown error', async () => {
        mockFetchWithRetry.mockResolvedValue({
            ok: false,
            status: 403,
            statusText: 'Forbidden'
        });

        let caughtError: any;
        try {
            await getConversation(mockToken, mockConversationId);
        } catch (err) {
            caughtError = err;
        }

        expect(caughtError).toBeDefined();
        expect(caughtError.status).toBe(403);
        expect(caughtError.message).toContain('403');
    });

    test('getConversation returns title from response', async () => {
        const mockBackendResponse = {
            promptAndResponseList: [],
            title: 'My Conversation'
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue(mockBackendResponse)
        });

        const result = await getConversation(mockToken, mockConversationId);

        expect(result?.title).toBe('My Conversation');
        expect(result?.blocks).toHaveLength(0);
    });

    test('getConversation keeps the space, chat when the server names none', async () => {
        const respond = (body: object) => mockFetchWithRetry.mockResolvedValueOnce({ ok: true, json: jest.fn().mockResolvedValue(body) });
        respond({ promptAndResponseList: [], space: 'build' });
        respond({ promptAndResponseList: [], space: 'chat' });
        respond({ promptAndResponseList: [] });

        expect((await getConversation(mockToken, mockConversationId))?.space).toBe('build');
        expect((await getConversation(mockToken, mockConversationId))?.space).toBe('chat');
        expect((await getConversation(mockToken, mockConversationId))?.space).toBe('chat');
    });

    test('getConversation says when the server withheld a build conversation, keeping its title', async () => {
        mockFetchWithRetry.mockResolvedValueOnce({
            ok: true,
            json: jest.fn().mockResolvedValue({ promptAndResponseList: [], title: 'Fix the build', space: 'build', contentWithheld: true }),
        });
        mockFetchWithRetry.mockResolvedValueOnce({ ok: true, json: jest.fn().mockResolvedValue({ promptAndResponseList: [] }) });

        const withheld = await getConversation(mockToken, mockConversationId);
        expect(withheld).toMatchObject({ title: 'Fix the build', space: 'build', contentWithheld: true, blocks: [] });
        expect((await getConversation(mockToken, mockConversationId))?.contentWithheld).toBe(false);
    });

    test('getConversation handles block with no responses', async () => {
        const mockBackendResponse = {
            promptAndResponseList: [
                {
                    prompt: { instructionId: '', instructionVersion: '', prompt: 'Hello' },
                    responses: []
                }
            ]
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue(mockBackendResponse)
        });

        const result = await getConversation(mockToken, mockConversationId);

        expect(result?.blocks).toHaveLength(1);
        expect(result?.blocks[0].responseMessages).toHaveLength(0);
        expect(result?.blocks[0].prompt).toBe('Hello');
    });

    test('getConversation returns instructionId from the latest prompt that has one', async () => {
        const mockBackendResponse = {
            promptAndResponseList: [
                {
                    prompt: { instructionId: 'INS-abc123', instructionVersion: '5', prompt: 'Hello' },
                    responses: [{ text: 'Hi', aiVendor: 'OPENAI', conversationId: mockConversationId, messageId: 'msg-1' }]
                },
                {
                    prompt: { instructionId: 'INS-other', instructionVersion: '1', prompt: 'Second' },
                    responses: []
                }
            ]
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue(mockBackendResponse)
        });

        const result = await getConversation(mockToken, mockConversationId);

        // The most recent prompt with an instruction wins
        expect(result?.instructionId).toBe('INS-other');
    });

    test('getConversation skips trailing prompts with blank instructionId', async () => {
        const mockBackendResponse = {
            promptAndResponseList: [
                {
                    prompt: { instructionId: '', instructionVersion: '', prompt: 'No instruction yet' },
                    responses: []
                },
                {
                    prompt: { instructionId: 'INS-abc123', instructionVersion: '5', prompt: 'With instruction' },
                    responses: []
                },
                {
                    prompt: { instructionId: '', instructionVersion: '', prompt: 'Blank again' },
                    responses: []
                }
            ]
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue(mockBackendResponse)
        });

        const result = await getConversation(mockToken, mockConversationId);

        // Blank instructionIds never win over an earlier real one
        expect(result?.instructionId).toBe('INS-abc123');
    });

    test('getConversation returns null instructionId when promptAndResponseList is empty', async () => {
        const mockBackendResponse = {
            promptAndResponseList: [],
            title: 'Empty Chat'
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue(mockBackendResponse)
        });

        const result = await getConversation(mockToken, mockConversationId);

        expect(result?.instructionId).toBeNull();
    });

    test('getConversation maps unknown vendor to default (OPENAI)', async () => {
        const mockBackendResponse = {
            promptAndResponseList: [
                {
                    prompt: { instructionId: '', instructionVersion: '', prompt: 'Hello' },
                    responses: [{
                        text: 'World',
                        aiVendor: null, // No vendor
                        conversationId: mockConversationId,
                        messageId: 'msg-1'
                    }]
                }
            ]
        };

        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue(mockBackendResponse)
        });

        const result = await getConversation(mockToken, mockConversationId);

        expect(result?.blocks[0].responseMessages[0].aiVendor).toBe(AIVendor.OPENAI);
    });

    test('shareConversation posts the share payload', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: true });

        await shareConversation(mockToken, mockConversationId, 'cust-9', 'EDIT');

        expect(mockFetchWithRetry).toHaveBeenCalledWith(endpoints.conversationShare, {
            method: 'POST',
            safeToRepeat: 'share',
            changes: expect.anything(),
            access: { thing: `access:conversation:${mockConversationId}:cust-9`, gives: 'EDIT' },
            headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${mockToken}`,
            },
            body: JSON.stringify({
                conversationId: mockConversationId,
                targetCustomerId: 'cust-9',
                role: 'EDIT',
            }),
        });
    });

    test('shareConversation throws on non-ok response', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: false, status: 403, statusText: 'Forbidden' });

        await expect(shareConversation(mockToken, mockConversationId, 'cust-9'))
            .rejects.toThrow('Share Conversation failed: 403 Forbidden');
    });

    test('unshareConversation deletes with query params', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: true });

        await unshareConversation(mockToken, mockConversationId, 'cust-9');

        expect(mockFetchWithRetry).toHaveBeenCalledWith(
            `${endpoints.conversationShare}?conversationId=${mockConversationId}&targetCustomerId=cust-9`,
            expect.objectContaining({ method: 'DELETE' })
        );
    });

    test('unshareConversation throws on non-ok response', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' });

        await expect(unshareConversation(mockToken, mockConversationId, 'cust-9'))
            .rejects.toThrow('Unshare Conversation failed: 404 Not Found');
    });

    test('getConversationSharedUsers returns the user list', async () => {
        const users = [{ customerId: 'cust-9', username: 'sam' }];
        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue(users),
        });

        const result = await getConversationSharedUsers(mockToken, mockConversationId);

        expect(mockFetchWithRetry).toHaveBeenCalledWith(
            endpoints.conversationSharedUsers(mockConversationId),
            expect.objectContaining({ method: 'GET' })
        );
        expect(result).toEqual(users);
    });

    test('getConversationSharedUsers throws on non-ok response', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: false, status: 500, statusText: 'Internal Server Error' });

        await expect(getConversationSharedUsers(mockToken, mockConversationId))
            .rejects.toThrow('Get Conversation Shared Users failed: 500 Internal Server Error');
    });
});
// Trigger coverage run
// Trigger coverage run
