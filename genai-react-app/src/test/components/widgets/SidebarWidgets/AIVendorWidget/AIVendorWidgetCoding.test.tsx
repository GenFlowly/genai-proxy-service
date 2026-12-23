import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import AIVendorWidget from '../../../../../components/widgets/SidebarWidgets/AIVendorWidget/AIVendorWidget';
import { useSidebarWidget } from '../../../../../hooks/useSidebarWidget';
import { useCodingAgentSelected } from '../../../../../hooks/useCodingAgentSelected';
import { useAuth } from '../../../../../context/AuthContext';
import { useToast } from '../../../../../context/ToastContext';
import { withQueryClient } from '../../../../utils/queryWrapper';
import { AIVendor } from '../../../../../constants/vendors';
import { APIKeyStatus } from '../../../../../models/storeCustomerVendorAPIKeys.models';
import * as refreshService from '../../../../../services/getTextGenerationModelsService';

jest.mock('../../../../../hooks/useSidebarWidget');
jest.mock('../../../../../hooks/useCodingAgentSelected');
jest.mock('../../../../../hooks/useLocalCodeAgent', () => ({ useLocalCodeAgent: () => null }));
jest.mock('../../../../../context/AuthContext');
jest.mock('../../../../../context/ToastContext');
jest.mock('../../../../../services/getTextGenerationModelsService');
jest.mock('../../../../../services/saveAIConfigService');
jest.mock('../../../../../hooks/useVendorDisplayNames', () => ({
    useVendorDisplayNames: () => (vendorId: string) => ({ OPENAI: 'OpenAI', XAI: 'xAI' } as Record<string, string>)[vendorId] ?? vendorId,
}));

describe('the Models card with a coding agent', () => {
    const setModel = jest.fn();
    const render2 = (codingAgent: boolean) => {
        (useCodingAgentSelected as jest.Mock).mockReturnValue(codingAgent);
        (useSidebarWidget as jest.Mock).mockReturnValue({
            ai: {
                config: [{ aiVendor: AIVendor.OPENAI, model: 'gpt-5.4-nano' }, { aiVendor: 'XAI', model: '' }],
                setSelectedModelForAIVendor: setModel,
                selectedAgentId: 'GRP_CODER',
            },
            auth: {
                getAccessTokenSilently: jest.fn().mockResolvedValue('token'),
                customerId: 'cust-123',
                isAuthenticated: true,
                aiVendorAPIKeyStatusList: [
                    { aiVendor: AIVendor.OPENAI, status: APIKeyStatus.VALID, isAPIKeyValid: true },
                    { aiVendor: 'XAI', status: APIKeyStatus.VALID, isAPIKeyValid: true },
                ],
            },
        });
        return render(withQueryClient(<AIVendorWidget />));
    };

    beforeEach(() => {
        jest.clearAllMocks();
        (useToast as jest.Mock).mockReturnValue({ showToast: jest.fn() });
        (useAuth as jest.Mock).mockReturnValue({ isAuthenticated: true, customerId: 'cust-123', cacheVersions: null, getAccessTokenSilently: jest.fn().mockResolvedValue('token') });
        (refreshService.getTextGenerationModels as jest.Mock).mockResolvedValue({
            aiVendorModelList: [
                { aiVendor: AIVendor.OPENAI, modelsList: ['gpt-5.4-nano'] },
                { aiVendor: 'XAI', modelsList: ['grok-4.3'] },
            ],
        });
    });

    test('switching a second model on switches the first off, and the card says why', async () => {
        render2(true);
        expect(screen.getByTestId('one-model-for-coding')).toHaveTextContent('runs on one model at a time');
        await screen.findByRole('switch', { name: 'xAI' });
        await new Promise(r => setTimeout(r, 0));
        fireEvent.click(screen.getByRole('switch', { name: 'xAI' }));
        expect(setModel).toHaveBeenCalledWith(AIVendor.OPENAI, '');
        expect(setModel).toHaveBeenLastCalledWith('XAI', 'grok-4.3');
    });

    test('without a coding agent, models switch on side by side and there is no note', async () => {
        render2(false);
        expect(screen.queryByTestId('one-model-for-coding')).not.toBeInTheDocument();
        await screen.findByRole('switch', { name: 'xAI' });
        await new Promise(r => setTimeout(r, 0));
        fireEvent.click(screen.getByRole('switch', { name: 'xAI' }));
        expect(setModel).not.toHaveBeenCalledWith(AIVendor.OPENAI, '');
        expect(setModel).toHaveBeenCalledWith('XAI', 'grok-4.3');
    });
});
