import { getCustomerInstructions, createInstruction, createInstructionDraft, getInstructionTemplates, getInstructionVersion } from '../../services/instructionService';
import { fetchWithRetry } from '../../utils/apiUtils';
import { endpoints } from '../../config/endpoints';
import { HttpMethod } from '../../constants/http';
import {
    mockInstructionResponse,
    mockCustomerInstructionListResponse,
    mockCreateInstructionRequest,
    mockUpdateInstructionRequest
} from '../fixtures/instruction';

// Mock dependencies
jest.mock('../../utils/apiUtils');

const mockFetchWithRetry = fetchWithRetry as jest.Mock;

describe('instructionService', () => {
    const mockToken = 'mock-auth-token';

    beforeEach(() => {
        jest.clearAllMocks();
    });

    // 1. getCustomerInstructions
    test('getCustomerInstructions calls API and returns list', async () => {
        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue(mockCustomerInstructionListResponse)
        });

        const result = await getCustomerInstructions(mockToken);

        expect(mockFetchWithRetry).toHaveBeenCalledWith(endpoints.getCustomerInstructions, {
            method: HttpMethod.GET,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${mockToken}`,
            },
        });

        expect(result).toEqual(mockCustomerInstructionListResponse);
        expect(result.instructions).toHaveLength(2);
    });

    test('getCustomerInstructions throws error on failure', async () => {
        mockFetchWithRetry.mockResolvedValue({
            ok: false,
            status: 401,
            statusText: 'Unauthorized'
        });

        await expect(getCustomerInstructions(mockToken))
            .rejects.toThrow('Get Instructions failed: 401 Unauthorized');
    });

    // 2. createInstruction
    test('createInstruction calls POST and returns new instruction', async () => {
        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue(mockInstructionResponse)
        });

        const result = await createInstruction(mockToken, mockCreateInstructionRequest);

        expect(mockFetchWithRetry).toHaveBeenCalledWith(endpoints.createInstruction, {
            method: HttpMethod.POST,
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${mockToken}`,
            },
            body: JSON.stringify(mockCreateInstructionRequest)
        });

        expect(result).toEqual(mockInstructionResponse);
    });

    test('createInstruction calls POST (update scenario) and returns updated instruction', async () => {
        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue(mockInstructionResponse)
        });

        await createInstruction(mockToken, mockUpdateInstructionRequest);

        expect(mockFetchWithRetry).toHaveBeenCalledWith(endpoints.createInstruction, {
            method: HttpMethod.POST,
            headers: expect.anything(),
            body: JSON.stringify(mockUpdateInstructionRequest)
        });
    });

    test('createInstruction throws error on failure', async () => {
        mockFetchWithRetry.mockResolvedValue({
            ok: false,
            status: 500,
            statusText: 'Server Error'
        });

        await expect(createInstruction(mockToken, mockCreateInstructionRequest))
            .rejects.toThrow('Create Instruction failed: 500 Server Error');
    });

    // 4. shareInstruction
    test('shareInstruction calls POST', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: true });
        
        const { shareInstruction } = require('../../services/instructionService');
        await shareInstruction(mockToken, 'inst-1', 'cust-2', 'EDIT');
        
        expect(mockFetchWithRetry).toHaveBeenCalledWith(`${endpoints.createInstruction}/share`, {
            method: HttpMethod.POST,
            safeToRepeat: 'share',
            changes: expect.anything(),
            access: { thing: 'access:instruction:inst-1:cust-2', gives: 'EDIT' },
            headers: {
                'Content-Type': 'application/json',
                'Authorization': `Bearer ${mockToken}`,
            },
            body: JSON.stringify({ instructionId: 'inst-1', targetCustomerId: 'cust-2', role: 'EDIT' }),
        });
    });

    test('shareInstruction throws error on failure', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: false, status: 500, statusText: 'Server Error' });
        const { shareInstruction } = require('../../services/instructionService');
        await expect(shareInstruction(mockToken, 'inst-1', 'cust-2')).rejects.toThrow('Share Instruction failed: 500 Server Error');
    });

    // 5. unshareInstruction
    test('unshareInstruction calls DELETE', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: true });
        
        const { unshareInstruction } = require('../../services/instructionService');
        await unshareInstruction(mockToken, 'inst-1', 'cust-2');
        
        expect(mockFetchWithRetry).toHaveBeenCalledWith(`${endpoints.createInstruction}/share?instructionId=inst-1&targetCustomerId=cust-2`, {
            method: HttpMethod.DELETE,
            changes: expect.anything(),
            access: { thing: 'access:instruction:inst-1:cust-2', gives: null },
            headers: expect.anything(),
        });
    });

    test('unshareInstruction throws error on failure', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: false, status: 403, statusText: 'Forbidden' });
        const { unshareInstruction } = require('../../services/instructionService');
        await expect(unshareInstruction(mockToken, 'inst-1', 'cust-2')).rejects.toThrow('Unshare Instruction failed: 403 Forbidden');
    });

    // 6. deleteInstruction
    test('deleteInstruction calls DELETE', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: true });
        
        const { deleteInstruction } = require('../../services/instructionService');
        await deleteInstruction(mockToken, 'inst-1');
        
        expect(mockFetchWithRetry).toHaveBeenCalledWith(`${endpoints.createInstruction}/inst-1`, {
            method: HttpMethod.DELETE,
            headers: expect.anything(),
        });
    });

    test('deleteInstruction throws error on failure', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: false, status: 400, statusText: 'Bad Request' });
        const { deleteInstruction } = require('../../services/instructionService');
        await expect(deleteInstruction(mockToken, 'inst-1')).rejects.toThrow('Delete Instruction failed: 400 Bad Request');
    });

    // 7. getInstructionSharedUsers
    test('getInstructionSharedUsers calls GET and returns users', async () => {
        const mockUsers = [{ customerId: 'c2', username: 'user2', role: 'VIEW' }];
        mockFetchWithRetry.mockResolvedValue({
            ok: true,
            json: jest.fn().mockResolvedValue(mockUsers)
        });
        
        const { getInstructionSharedUsers } = require('../../services/instructionService');
        const result = await getInstructionSharedUsers(mockToken, 'inst-1');
        
        expect(mockFetchWithRetry).toHaveBeenCalledWith(`${endpoints.createInstruction}/shared?instructionId=inst-1`, {
            method: HttpMethod.GET,
            headers: expect.anything(),
        });
        expect(result).toEqual(mockUsers);
    });

    test('getInstructionSharedUsers throws error on failure', async () => {
        mockFetchWithRetry.mockResolvedValue({ ok: false, status: 404, statusText: 'Not Found' });
        const { getInstructionSharedUsers } = require('../../services/instructionService');
        await expect(getInstructionSharedUsers(mockToken, 'inst-1')).rejects.toThrow('Get Shared Users failed: 404 Not Found');
    });
});
// trigger coverage run
// trigger coverage
// Trigger coverage run

describe('instructionService write-through', () => {
    const { setInstructionsCustomer, getInstructions } = require('../../stores/instructionsStore');
    const mockFetch = fetchWithRetry as jest.Mock;

    test('createInstruction upserts the new version into the instruction store', async () => {
        setInstructionsCustomer('CU_WT_INST');
        const created = { id: 'inst-wt', version: 1, name: 'WT', instructions: 'do x' };
        mockFetch.mockResolvedValue({ ok: true, json: jest.fn().mockResolvedValue(created) });

        await createInstruction('tok', { instruction: 'do x', instructionName: 'WT' });

        expect(getInstructions()[0]).toEqual(created);
    });

    test('deleteInstruction drops every version from the instruction store', async () => {
        setInstructionsCustomer('CU_WT_INST_DEL');
        const created = { id: 'inst-gone', version: 1, name: 'Gone', instructions: 'x' };
        mockFetch.mockResolvedValue({ ok: true, json: jest.fn().mockResolvedValue(created) });
        await createInstruction('tok', { instruction: 'x', instructionName: 'Gone' });

        mockFetch.mockResolvedValue({ ok: true });
        const { deleteInstruction } = require('../../services/instructionService');
        await deleteInstruction('tok', 'inst-gone');

        expect(getInstructions().some((i: any) => i.id === 'inst-gone')).toBe(false);
    });

    test('getInstructionVersion asks for one version and says why when refused', async () => {
        mockFetchWithRetry.mockResolvedValueOnce({ ok: true, json: jest.fn().mockResolvedValue(mockInstructionResponse) });
        await expect(getInstructionVersion('tok', 'INS 1', 3)).resolves.toEqual(mockInstructionResponse);
        expect(mockFetchWithRetry).toHaveBeenCalledWith(endpoints.instructionVersion('INS 1', 3), {
            method: HttpMethod.GET,
            headers: { Authorization: 'Bearer tok' },
        });
        expect(endpoints.instructionVersion('INS 1', 3)).toMatch(/\/instruction\/version\?instructionId=INS%201&version=3$/);

        const body = { error: 'Instruction version not found', code: 'INSTRUCTION_VERSION_NOT_FOUND' };
        mockFetchWithRetry.mockResolvedValueOnce({ ok: false, status: 404, statusText: 'Not Found', clone() { return this }, json: jest.fn().mockResolvedValue(body) });
        await expect(getInstructionVersion('tok', 'INS1', 9)).rejects.toMatchObject({ status: 404, code: 'INSTRUCTION_VERSION_NOT_FOUND' });
    });

    test('createInstructionDraft mints the id and lists the draft for its owner at once', async () => {
        mockFetchWithRetry.mockResolvedValueOnce({ ok: true, json: jest.fn().mockResolvedValue({ id: 'INS-NEW' }) });
        const blocks = [{ type: 'text' as const, text: 'You review decks.' }];
        await expect(createInstructionDraft('tok', { name: 'Seed', blocks })).resolves.toEqual({ id: 'INS-NEW' });
        expect(mockFetchWithRetry).toHaveBeenCalledWith(endpoints.instructionDraft, {
            method: HttpMethod.POST,
            background: true,
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
            body: JSON.stringify({ name: 'Seed', blocks }),
        });
        expect(getInstructions()[0]).toMatchObject({ id: 'INS-NEW', version: 0, name: 'Seed', role: 'OWNER', blocks, draft: { baseVersion: 0 } });
    });

    test('getInstructionTemplates lists the starting points', async () => {
        mockFetchWithRetry.mockResolvedValueOnce({ ok: true, json: jest.fn().mockResolvedValue({ instructions: [mockInstructionResponse] }) });
        await expect(getInstructionTemplates('tok')).resolves.toEqual({ instructions: [mockInstructionResponse] });
        expect(mockFetchWithRetry).toHaveBeenCalledWith(endpoints.instructionTemplates, { method: HttpMethod.GET, headers: { Authorization: 'Bearer tok' } });
    });
});
