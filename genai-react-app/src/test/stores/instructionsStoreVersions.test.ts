import {
    getInstructions,
    getInstructionsStamp,
    removeInstruction,
    replaceInstructions,
    seedInstructions,
    setInstructionsCustomer,
    upsertInstruction,
} from '../../stores/instructionsStore';
import { InstructionResponse } from '../../models/instruction.models';

const version = (number: number, extra: Partial<InstructionResponse> = {}) =>
    ({ id: 'I1', version: number, name: `Name v${number}`, instruction: 'x', ...extra }) as InstructionResponse;
const other = { id: 'I2', version: 1, name: 'Other', instruction: 'y' } as InstructionResponse;

describe('instructionsStore holds the latest version of each instruction', () => {
    beforeEach(() => {
        localStorage.clear();
        sessionStorage.clear();
        setInstructionsCustomer(null);
        setInstructionsCustomer('C1');
    });

    test('a list with several versions keeps the newest of each, in the order it names them', () => {
        replaceInstructions('C1', [version(2), other, version(3), version(1)]);
        expect(getInstructions().map(i => [i.id, i.version])).toEqual([['I1', 3], ['I2', 1]]);
    });

    test('/onboard landing after the list keeps the list and its usage counts', () => {
        replaceInstructions('C1', [version(3, { usageCount: 12 })]);
        seedInstructions('C1', [version(3)]);
        expect(getInstructions()[0].usageCount).toBe(12);
    });

    test('the list landing after /onboard replaces it', () => {
        seedInstructions('C1', [version(2)]);
        replaceInstructions('C1', [version(3), other]);
        expect(getInstructions()).toHaveLength(2);
        expect(getInstructions()[0].version).toBe(3);
    });

    test('a different customer, or logging out, starts over', () => {
        replaceInstructions('C1', [version(3), other]);
        seedInstructions('C2', [version(3)]);
        expect(getInstructions()).toHaveLength(1);
        setInstructionsCustomer(null);
        setInstructionsCustomer('C1');
        seedInstructions('C1', [version(1)]);
        expect(getInstructions()[0].version).toBe(1);
    });

    test('a commit replaces the entry, keeping the usage only the list knows; an older one is ignored', () => {
        replaceInstructions('C1', [version(3, { usageCount: 5, lastUsedAt: '2026-12-01T00:00:00Z' }), other]);
        upsertInstruction(version(4, { draft: null }));
        expect(getInstructions()).toHaveLength(2);
        expect(getInstructions()[0]).toMatchObject({ version: 4, usageCount: 5, lastUsedAt: '2026-12-01T00:00:00Z', draft: null });
        upsertInstruction(version(2));
        expect(getInstructions()[0].version).toBe(4);
        upsertInstruction({ id: 'I3', version: 0, name: '', instruction: '' } as InstructionResponse);
        expect(getInstructions()[0].id).toBe('I3');
        removeInstruction('I3');
        expect(getInstructions().map(i => i.id)).toEqual(['I1', 'I2']);
    });

    test('the cache version the list was fetched at is kept with it, and survives a reload', () => {
        replaceInstructions('C1', [version(3)], '7.2');
        replaceInstructions('C1', [version(4)]);
        expect(getInstructionsStamp()).toEqual({ customerId: 'C1', version: '7.2' });
        setInstructionsCustomer(null);
        setInstructionsCustomer('C1');
        expect(getInstructionsStamp()).toEqual({ customerId: 'C1', version: '7.2' });
        expect(getInstructions().map(i => i.version)).toEqual([4]);
    });

    test('a cache from before (every version, no stamp) loads as the latest of each', () => {
        sessionStorage.setItem('C2_instructions', JSON.stringify([version(1), version(2), other]));
        setInstructionsCustomer('C2');
        expect(getInstructions().map(i => [i.id, i.version])).toEqual([['I1', 2], ['I2', 1]]);
        expect(getInstructionsStamp().version).toBeNull();
    });

    test('after a reload, /onboard leaves the stamped list and its usage counts', () => {
        replaceInstructions('C1', [version(3, { usageCount: 12 }), other], '7.2');
        setInstructionsCustomer(null);
        setInstructionsCustomer('C1');
        seedInstructions('C1', [version(3), other]);
        expect(getInstructions()[0].usageCount).toBe(12);
        expect(getInstructionsStamp()).toEqual({ customerId: 'C1', version: '7.2' });
    });

    test('a list /onboard seeds carries no stamp, so the list route is fetched for its counts', () => {
        replaceInstructions('C1', [version(3, { usageCount: 12 })], '7.2');
        seedInstructions('C2', [version(1)]);
        expect(getInstructionsStamp()).toEqual({ customerId: 'C2', version: null });
    });
});

