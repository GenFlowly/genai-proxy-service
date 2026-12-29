import React from 'react';
import { act, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ContextSettings } from './ContextSettings';
import { useAuth } from '../../../context/AuthContext';
import { useToast } from '../../../context/ToastContext';
import { fetchWithRetry } from '../../../utils/apiUtils';
import { getTextGenerationModels } from '../../../services/getTextGenerationModelsService';
import { APIKeyStatus } from '../../../models/storeCustomerVendorAPIKeys.models';
import { getAiPreferences, replaceAiPreferences } from '../../../stores/aiPreferencesStore';
import { renderSettingsPage } from '../settingsTestUtils';
import { withQueryClient } from '../../../test/utils/queryWrapper';
import { endpoints } from '../../../config/endpoints';
import { ChangeReplacedError } from '../../../utils/changeOrder';

jest.mock('../../../context/AuthContext');
jest.mock('../../../context/ToastContext');
jest.mock('../../../utils/apiUtils');
jest.mock('../../../services/getTextGenerationModelsService');

const mockUseAuth = useAuth as jest.Mock;
const mockUseToast = useToast as jest.Mock;
const mockFetch = fetchWithRetry as jest.Mock;
const mockGetModels = getTextGenerationModels as jest.Mock;

const ok = () => ({ ok: true, status: 200, statusText: 'OK', json: async () => ({}) });
const refused = (body: object) => ({ ok: false, status: 400, statusText: 'Bad Request', json: async () => body });
const saves = () => mockFetch.mock.calls.filter(([url]) => url === endpoints.saveAIConfig);
/** The aiConfigPreferences of the n-th save request. */
const sent = (n = 0) => JSON.parse(saves()[n][1].body).aiConfigPreferences;

const switchEl = () => screen.getByTestId('context-snapshots-switch');
const select = (key: string) => screen.getByTestId(`context-${key}`) as HTMLSelectElement;

const renderPage = () => renderSettingsPage(withQueryClient(<ContextSettings />));
/** Lets the model lists land. */
const modelsLoaded = async () => {
    await waitFor(() => expect(mockGetModels).toHaveBeenCalled());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
};

describe('ContextSettings', () => {
    const showToast = jest.fn();
    const getAccessTokenSilently = jest.fn();

    beforeEach(() => {
        jest.clearAllMocks();
        localStorage.clear();
        act(() => replaceAiPreferences('CU-test', {}));
        getAccessTokenSilently.mockResolvedValue('tok');
        mockUseAuth.mockReturnValue({
            isAuthenticated: true,
            isSessionAuthenticated: false,
            customerId: 'CU-test',
            getAccessTokenSilently,
            aiVendorAPIKeyStatusList: [
                { aiVendor: 'OPENAI', status: APIKeyStatus.VALID },
                { aiVendor: 'CLAUDE', status: APIKeyStatus.NOT_SET },
                { aiVendor: 'xai', status: APIKeyStatus.VALID },
            ],
        });
        mockUseToast.mockReturnValue({ showToast });
        mockGetModels.mockResolvedValue({
            aiVendorModelList: [
                { aiVendor: 'OPENAI', modelsList: ['gpt-5.4-nano', 'gpt-5.4'] },
                { aiVendor: 'xai', modelsList: ['grok-4.3'] },
            ],
        });
        mockFetch.mockResolvedValue(ok());
    });

    test('shows every default when nothing was changed', () => {
        renderPage();

        expect(screen.getByRole('heading', { level: 1, name: 'Context' })).toBeInTheDocument();
        expect(screen.getAllByText('Snapshots on').length).toBeGreaterThan(0);
        expect(screen.getByText('What it does')).toBeInTheDocument();
        expect(switchEl()).toHaveAttribute('aria-checked', 'true');
        expect(select('summarize-at').value).toBe('70');
        expect(select('turns').value).toBe('6');
        expect(select('size').value).toBe('medium');
        expect(select('rebuild').value).toBe('5');
        expect(screen.getByRole('option', { name: '70% (default)' })).toBeInTheDocument();
        expect(screen.getByRole('option', { name: '5 snapshots (default)' })).toBeInTheDocument();
        expect(screen.getByText(/older turns are summarized/)).toBeInTheDocument();
    });

    test('the model picker offers Automatic and only the vendors with a key', () => {
        renderPage();

        expect(screen.getByTestId('vendor-select-automatic')).toBeInTheDocument();
        expect(screen.getByTestId('vendor-select-OPENAI')).toBeInTheDocument();
        expect(screen.getByTestId('vendor-select-xai')).toBeInTheDocument();
        expect(screen.queryByTestId('vendor-select-CLAUDE')).not.toBeInTheDocument();
        expect(screen.queryByTestId('vendor-select-GEMINI')).not.toBeInTheDocument();
        expect(screen.queryByTestId('agent-model-select')).not.toBeInTheDocument();
    });

    test('shows the stored values, and a value the server would not accept as its default', async () => {
        act(() => replaceAiPreferences('CU-test', {
            contextSnapshotsEnabled: false,
            contextSummarizeAtPercent: 85,
            contextTurnsPerSnapshot: 99,
            contextSnapshotSize: 'large',
            contextRebuildEvery: 3,
            contextSnapshotModel: { aiVendor: 'OPENAI', model: 'gpt-5.4' },
        }));

        renderPage();

        expect(switchEl()).toHaveAttribute('aria-checked', 'false');
        expect(screen.getAllByText('Snapshots off').length).toBeGreaterThan(0);
        expect(select('summarize-at').value).toBe('85');
        expect(select('turns').value).toBe('6');
        expect(select('size').value).toBe('large');
        expect(select('rebuild').value).toBe('3');
        expect(await screen.findByTestId('agent-model-select')).toHaveValue('gpt-5.4');
    });

    test('changing a setting saves only that setting', async () => {
        renderPage();

        await userEvent.selectOptions(select('turns'), '8');

        await waitFor(() => expect(saves()).toHaveLength(1));
        expect(sent()).toEqual({ contextTurnsPerSnapshot: 8 });
        await waitFor(() => expect(select('turns').value).toBe('8'));
        expect(getAiPreferences()?.contextTurnsPerSnapshot).toBe(8);
        expect(select('rebuild').value).toBe('5');
    });

    test('turning snapshots off saves only the switch', async () => {
        renderPage();

        await userEvent.click(switchEl());

        await waitFor(() => expect(saves()).toHaveLength(1));
        expect(sent()).toEqual({ contextSnapshotsEnabled: false });
        await waitFor(() => expect(switchEl()).toHaveAttribute('aria-checked', 'false'));
        expect(switchEl()).not.toBeDisabled();
    });

    test('picking a vendor saves nothing until a model is chosen; the model saves, and Automatic clears it', async () => {
        renderPage();
        await modelsLoaded();
        expect(mockGetModels).toHaveBeenCalledWith('tok', 'CU-test', { aiVendor: ['OPENAI', 'xai'] });

        await userEvent.click(screen.getByTestId('vendor-select-OPENAI'));

        expect(await screen.findByTestId('agent-model-select')).toHaveValue('');
        expect(saves()).toHaveLength(0);

        await userEvent.click(screen.getByTestId('vendor-select-xai'));
        await userEvent.selectOptions(screen.getByTestId('agent-model-select'), 'grok-4.3');

        await waitFor(() => expect(saves()).toHaveLength(1));
        expect(sent(0)).toEqual({ contextSnapshotModel: { aiVendor: 'xai', model: 'grok-4.3' } });

        await userEvent.click(screen.getByTestId('vendor-select-automatic'));

        await waitFor(() => expect(saves()).toHaveLength(2));
        expect(sent(1)).toEqual({ contextSnapshotModel: { aiVendor: '', model: '' } });
        await waitFor(() => expect(screen.queryByTestId('agent-model-select')).not.toBeInTheDocument());
    });

    test('a newer choice of the same setting takes the place of one that waits, without a word (UA-851)', async () => {
        let giveUp = () => {};
        mockFetch.mockReturnValueOnce(new Promise((_resolve, reject) => { giveUp = () => reject(new ChangeReplacedError()); }));
        renderPage();
        await userEvent.selectOptions(select('summarize-at'), '85');
        await waitFor(() => expect(saves()).toHaveLength(1));
        await userEvent.selectOptions(select('summarize-at'), '50');
        await waitFor(() => expect(getAiPreferences()?.contextSummarizeAtPercent).toBe(50));

        await act(async () => { giveUp(); });
        expect(select('summarize-at').value).toBe('50');
        expect(getAiPreferences()?.contextSummarizeAtPercent).toBe(50);
        expect(showToast).not.toHaveBeenCalled();
    });

    test('a refused value shows the server message in the app\'s words and goes back', async () => {
        mockFetch.mockResolvedValue(refused({
            error: 'server wording',
            code: 'GENERATION_CONTEXT_REBUILD_EVERY_INVALID',
            params: { min: '1', max: '20' },
        }));
        renderPage();

        await userEvent.selectOptions(select('rebuild'), '12');

        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Rebuild every must be between 1 and 20 snapshots.'));
        expect(select('rebuild').value).toBe('5');
        expect(getAiPreferences()?.contextRebuildEvery).toBeUndefined();
    });

    test('a model from a vendor without a key is refused in the app\'s words', async () => {
        mockFetch.mockResolvedValue(refused({
            code: 'GENERATION_CONTEXT_SNAPSHOT_MODEL_NO_KEY',
            params: { vendor: 'xai' },
        }));
        renderPage();
        await modelsLoaded();

        await userEvent.click(screen.getByTestId('vendor-select-xai'));
        await userEvent.selectOptions(screen.getByTestId('agent-model-select'), 'grok-4.3');

        await waitFor(() => expect(showToast).toHaveBeenCalledWith(
            'The snapshot model needs a xai key. Add one, or pick a model from a vendor you have a key for.'
        ));
        expect(screen.getByTestId('vendor-select-automatic')).toBeInTheDocument();
    });

    test('asks to log in instead of saving when signed out', async () => {
        mockUseAuth.mockReturnValue({ ...mockUseAuth(), isAuthenticated: false });
        renderPage();

        await userEvent.click(switchEl());

        expect(showToast).toHaveBeenCalledWith('Please log in first.');
        expect(saves()).toHaveLength(0);
    });
});
