import React from 'react';
import { render } from '@testing-library/react';
import CodingAgentModelGuard from '../../../../components/common/CodingAgentModelGuard/CodingAgentModelGuard';
import { useAI } from '../../../../context/AIContext';
import { useCodingAgentSelected } from '../../../../hooks/useCodingAgentSelected';

jest.mock('../../../../context/AIContext');
jest.mock('../../../../hooks/useCodingAgentSelected');

describe('CodingAgentModelGuard', () => {
    const setModel = jest.fn();
    const config = [
        { aiVendor: 'OPENAI', model: 'gpt-5.4-nano' },
        { aiVendor: 'CLAUDE', model: '' },
        { aiVendor: 'XAI', model: 'grok-4.3' },
    ];
    beforeEach(() => {
        jest.clearAllMocks();
        (useAI as jest.Mock).mockReturnValue({ config, selectedAgentId: 'GRP_CODER', setSelectedModelForAIVendor: setModel });
    });

    test('with a coding agent, keeps the first model on and switches the others off', () => {
        (useCodingAgentSelected as jest.Mock).mockReturnValue(true);
        render(<CodingAgentModelGuard />);
        expect(setModel).toHaveBeenCalledTimes(1);
        expect(setModel).toHaveBeenCalledWith('XAI', '');
        expect(useCodingAgentSelected).toHaveBeenCalledWith('GRP_CODER');
    });

    test('without one, leaves every model as it is', () => {
        (useCodingAgentSelected as jest.Mock).mockReturnValue(false);
        render(<CodingAgentModelGuard />);
        expect(setModel).not.toHaveBeenCalled();
    });
});
