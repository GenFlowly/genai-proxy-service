import React from 'react';
import { render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import AIVendorWidget from '../../../../../components/widgets/SidebarWidgets/AIVendorWidget/AIVendorWidget';
import { useSidebarWidget } from '../../../../../hooks/useSidebarWidget';
import { useCodingAgentSelected } from '../../../../../hooks/useCodingAgentSelected';
import { useLocalCodeAgent } from '../../../../../hooks/useLocalCodeAgent';
import { useAuth } from '../../../../../context/AuthContext';
import { useToast } from '../../../../../context/ToastContext';
import { withQueryClient } from '../../../../utils/queryWrapper';
import { MemoryRouter } from 'react-router';

jest.mock('../../../../../hooks/useSidebarWidget');
jest.mock('../../../../../hooks/useCodingAgentSelected');
jest.mock('../../../../../hooks/useLocalCodeAgent');
jest.mock('../../../../../context/AuthContext');
jest.mock('../../../../../context/ToastContext');
jest.mock('../../../../../services/getTextGenerationModelsService');
jest.mock('../../../../../services/saveAIConfigService');
jest.mock('../../../../../hooks/useVendorDisplayNames', () => ({
    useVendorDisplayNames: () => (vendorId: string) => ({ codex: 'Codex', 'claude-code': 'Claude Code' } as Record<string, string>)[vendorId] ?? vendorId,
}));

describe('the Models card on Build without the account', () => {
    const renderCard = (local: { cli: string } | null) => {
        (useLocalCodeAgent as jest.Mock).mockReturnValue(local && { ...local, model: null, agent: { graphId: 'GRP' }, aiConfig: { aiVendor: local.cli, model: local.cli } });
        (useSidebarWidget as jest.Mock).mockReturnValue({
            ai: { config: [], setSelectedModelForAIVendor: jest.fn(), setThinkingLevelForAIVendor: jest.fn() },
            auth: {
                getAccessTokenSilently: jest.fn().mockResolvedValue('token'),
                customerId: 'local',
                isAuthenticated: true,
                isSignedOut: false,
                aiVendorAPIKeyStatusList: [],
            },
        });
        return render(withQueryClient(<AIVendorWidget />));
    };

    beforeEach(() => {
        jest.clearAllMocks();
        (useCodingAgentSelected as jest.Mock).mockReturnValue(true);
        (useToast as jest.Mock).mockReturnValue({ showToast: jest.fn() });
        (useAuth as jest.Mock).mockReturnValue({ isAuthenticated: true, customerId: 'local', cacheVersions: null, getAccessTokenSilently: jest.fn().mockResolvedValue('token') });
    });

    test("as this Mac with a Code agent, the card names the agent's CLI instead of missing keys", () => {
        renderCard({ cli: 'codex' });
        expect(screen.getByTestId('runs-on-host')).toHaveTextContent('Runs with Codex on this Mac');
        expect(screen.queryByText('Add a key')).not.toBeInTheDocument();
        expect(screen.getByTestId('refresh-models-button')).toHaveAccessibleName('Runs with Codex on this Mac');
        expect(screen.getByTestId('save-models-button')).toBeDisabled();
    });

    test('each CLI by its name', () => {
        renderCard({ cli: 'claude-code' });
        expect(screen.getByTestId('runs-on-host')).toHaveTextContent('Runs with Claude Code on this Mac');
    });

    test('with no Code agent and no key, the card links to adding one, never an empty list (UA-615)', () => {
        renderCard(null);
        expect(screen.queryByTestId('runs-on-host')).not.toBeInTheDocument();
        expect(screen.getByTestId('models-add-key')).toHaveTextContent('Add a key');
        expect(screen.getByTestId('models-add-key')).toHaveAttribute('href', '/settings/byok/llm-keys');
    });

    test('inside the router the link is the page\'s own', () => {
        (useLocalCodeAgent as jest.Mock).mockReturnValue(null);
        (useSidebarWidget as jest.Mock).mockReturnValue({
            ai: { config: [], setSelectedModelForAIVendor: jest.fn(), setThinkingLevelForAIVendor: jest.fn() },
            auth: { getAccessTokenSilently: jest.fn(), customerId: 'local', isAuthenticated: true, isSignedOut: false, aiVendorAPIKeyStatusList: [] },
        });
        render(withQueryClient(<MemoryRouter><AIVendorWidget /></MemoryRouter>));
        expect(screen.getByTestId('models-add-key')).toHaveAttribute('href', '/settings/byok/llm-keys');
    });
});
