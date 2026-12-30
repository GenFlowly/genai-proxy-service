import React from 'react';
import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { OlderItemsRow } from './OlderItemsRow';
import { useAuth } from '../../../context/AuthContext';
import { useToast } from '../../../context/ToastContext';
import { embedOlderItemsAgain, EmbeddingVendor, getOlderItems } from '../../../services/embeddingKeysService';
import { withQueryClient } from '../../../test/utils/queryWrapper';
import { renderSettingsPage } from '../settingsTestUtils';
import { answerCalls } from '../../../test/utils/answerCalls';

jest.mock('../../../context/AuthContext');
jest.mock('../../../context/ToastContext');
jest.mock('../../../services/embeddingKeysService', () => ({
    ...jest.requireActual('../../../services/embeddingKeysService'),
    getOlderItems: jest.fn(),
    embedOlderItemsAgain: jest.fn(),
}));

const mockGet = getOlderItems as jest.Mock;
const mockStart = embedOlderItemsAgain as jest.Mock;
const OFFERED = { canEmbedAgain: true, model: 'voyage-4-large', vendor: EmbeddingVendor.VOYAGE };

describe('OlderItemsRow', () => {
    const showToast = jest.fn();
    const renderRow = () => renderSettingsPage(withQueryClient(<OlderItemsRow />));

    beforeEach(() => {
        answerCalls({ 'GET /api/v1/providers': { providers: [] } });
        jest.clearAllMocks();
        (useAuth as jest.Mock).mockReturnValue({
            customerId: 'cust-1', isAuthenticated: true, getAccessTokenSilently: jest.fn().mockResolvedValue('test-token'),
        });
        (useToast as jest.Mock).mockReturnValue({ showToast });
        mockGet.mockResolvedValue(OFFERED);
        mockStart.mockResolvedValue(undefined);
    });

    test('says who charges for it, starts once and goes away', async () => {
        renderRow();
        expect(await screen.findByText(/Voyage.* charges you/)).toBeInTheDocument();
        expect(mockStart).not.toHaveBeenCalled();
        let finish: () => void = () => undefined;
        mockStart.mockReturnValue(new Promise<void>(resolve => { finish = resolve; }));
        await userEvent.click(screen.getByTestId('add-older-items'));
        expect(screen.getByTestId('add-older-items')).toBeDisabled();
        finish();
        await waitFor(() => expect(screen.queryByTestId('older-items')).not.toBeInTheDocument());
        expect(mockStart.mock.calls).toEqual([['test-token']]);
        expect(showToast).toHaveBeenCalledWith('Your older items are being added. This can take a while.');
    });

    test.each([
        ['nothing is offered', () => mockGet.mockResolvedValue({ canEmbedAgain: false })],
        ['the server does not know it', () => mockGet.mockRejectedValue(new Error('404'))],
    ])('shows nothing when %s', async (_name, given) => {
        given();
        renderRow();
        await waitFor(() => expect(mockGet).toHaveBeenCalled());
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(screen.queryByTestId('older-items')).not.toBeInTheDocument();
    });

    test('started elsewhere already: says so and asks again', async () => {
        renderRow();
        await screen.findByTestId('add-older-items');
        mockStart.mockRejectedValue(new Error("Your older items don't need to be processed again."));
        mockGet.mockResolvedValue({ canEmbedAgain: false });
        await userEvent.click(screen.getByTestId('add-older-items'));
        await waitFor(() => expect(screen.queryByTestId('older-items')).not.toBeInTheDocument());
        expect(showToast).toHaveBeenCalledWith("Your older items don't need to be processed again.");
    });
});
