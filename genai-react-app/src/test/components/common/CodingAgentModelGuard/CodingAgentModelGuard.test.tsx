import React from 'react';
import { render } from '@testing-library/react';
import CodingAgentModelGuard from '../../../../components/common/CodingAgentModelGuard/CodingAgentModelGuard';
import { AIConfig, useAI } from '../../../../context/AIContext';
import { useCodingAgentSelected } from '../../../../hooks/useCodingAgentSelected';

jest.mock('../../../../context/AIContext');
jest.mock('../../../../hooks/useCodingAgentSelected');

describe('CodingAgentModelGuard', () => {
    // The Models card's setup, changed by the guard and by the person as AIContext would
    let config: AIConfig[];
    let setModel: jest.Mock;
    const models = () => Object.fromEntries(config.map(c => [c.aiVendor, c.model]));

    const renderGuard = (oneModelOnly: boolean) => {
        (useCodingAgentSelected as jest.Mock).mockReturnValue(oneModelOnly);
        const view = render(<CodingAgentModelGuard />);
        return {
            /** The page's agent changes (Build ↔ Chat, or another pick); the guard sees the setup as it is now. */
            agentNeedsOneModel: (next: boolean) => {
                (useCodingAgentSelected as jest.Mock).mockReturnValue(next);
                view.rerender(<CodingAgentModelGuard />);
            },
            settle: () => view.rerender(<CodingAgentModelGuard />),
        };
    };

    beforeEach(() => {
        jest.clearAllMocks();
        setModel = jest.fn((aiVendor: string, model: string) => {
            config = config.map(c => c.aiVendor === aiVendor ? { ...c, model } : c);
        });
        config = [
            { aiVendor: 'OPENAI', model: 'gpt-5.4-nano' },
            { aiVendor: 'CLAUDE', model: '' },
            { aiVendor: 'XAI', model: 'grok-4.3' },
        ];
        (useAI as jest.Mock).mockImplementation(() => ({ config, setSelectedModelForAIVendor: setModel }));
    });

    test('with a coding agent, keeps the first model on and switches the others off', () => {
        renderGuard(true);
        expect(setModel).toHaveBeenCalledTimes(1);
        expect(setModel).toHaveBeenCalledWith('XAI', '');
        expect(useCodingAgentSelected).toHaveBeenCalledWith();
    });

    test('without one, leaves every model as it is', () => {
        renderGuard(false);
        expect(setModel).not.toHaveBeenCalled();
    });

    test('back to an agent without a coding step (Chat), the models it switched off are on again', () => {
        const guard = renderGuard(true);
        guard.settle();
        expect(models()).toEqual({ OPENAI: 'gpt-5.4-nano', CLAUDE: '', XAI: '' });

        guard.agentNeedsOneModel(false);

        expect(setModel).toHaveBeenLastCalledWith('XAI', 'grok-4.3');
        expect(models()).toEqual({ OPENAI: 'gpt-5.4-nano', CLAUDE: '', XAI: 'grok-4.3' });
        // Once only: a later visit to Chat has nothing of the guard's to bring back
        guard.settle();
        guard.agentNeedsOneModel(false);
        expect(setModel).toHaveBeenCalledTimes(2);
    });

    test('a model the person picked for that vendor meanwhile stays', () => {
        const guard = renderGuard(true);
        guard.settle();
        // On Build the person swaps to xAI alone, with another of its models
        setModel('OPENAI', '');
        setModel('XAI', 'grok-4.3-mini');
        guard.settle();
        setModel.mockClear();

        guard.agentNeedsOneModel(false);

        expect(setModel).not.toHaveBeenCalled();
        expect(models()).toEqual({ OPENAI: '', CLAUDE: '', XAI: 'grok-4.3-mini' });
    });

    test('each vendor it switched off comes back, the ones the person left off stay off', () => {
        config = [
            { aiVendor: 'OPENAI', model: 'gpt-5.4-nano' },
            { aiVendor: 'CLAUDE', model: 'claude-haiku' },
            { aiVendor: 'XAI', model: 'grok-4.3' },
        ];
        const guard = renderGuard(true);
        guard.settle();
        expect(models()).toEqual({ OPENAI: 'gpt-5.4-nano', CLAUDE: '', XAI: '' });
        // The first model, which the guard kept, the person turns off on Build
        setModel('OPENAI', '');
        guard.settle();

        guard.agentNeedsOneModel(false);

        expect(models()).toEqual({ OPENAI: '', CLAUDE: 'claude-haiku', XAI: 'grok-4.3' });
    });
});
