import React from 'react';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import '@testing-library/jest-dom';
import VersionHistory from '../../../components/VersionHistory/VersionHistory';
import { useAuth } from '../../../context/AuthContext';
import * as versioningService from '../../../services/versioningService';

jest.mock('../../../context/AuthContext', () => ({ useAuth: jest.fn() }));
jest.mock('../../../services/versioningService', () => ({
    getVersionHistory: jest.fn(),
    getVersion: jest.fn(),
    restoreVersion: jest.fn(),
    discardDraft: jest.fn(),
}));

const page = (overrides = {}) => ({
    type: 'agents',
    entityId: 'G1',
    publishedVersion: 4,
    versions: [
        { version: 4, createdAt: '2026-12-07T10:00:00Z', authorId: 'CU1', authorName: 'nkrt', reason: 'COMMITTED', message: 'Shorter intro' },
        { version: 3, createdAt: '2026-12-06T10:00:00Z', authorId: 'CU1', authorName: 'nkrt', reason: 'RESTORED', details: { restoredFrom: '1' } },
        { version: 2, createdAt: '2026-12-05T10:00:00Z', authorId: 'System', reason: 'ADMIN' },
    ],
    nextBefore: 2,
    draft: null,
    ...overrides,
});

function renderHistory(props: Partial<React.ComponentProps<typeof VersionHistory>> = {}) {
    return render(
        <MemoryRouter>
            <VersionHistory type="agents" entityId="G1" editable {...props} />
        </MemoryRouter>
    );
}

describe('VersionHistory', () => {
    beforeEach(() => {
        jest.clearAllMocks();
        (useAuth as jest.Mock).mockReturnValue({ getAccessTokenSilently: () => Promise.resolve('tok') });
        (versioningService.getVersionHistory as jest.Mock).mockResolvedValue(page());
        (versioningService.getVersion as jest.Mock).mockImplementation(async (_t, _k, _id, version) => ({
            summary: { version }, snapshot: {}, text: version === 2 ? 'name: Agent\nsteps: 2' : 'name: Agent\nsteps: 3',
        }));
    });

    test('lists each version with why it was made, who made it and its message, the published one marked', async () => {
        renderHistory();

        const latest = await screen.findByTestId('timeline-v4');
        expect(latest).toHaveTextContent('Committed');
        expect(latest).toHaveTextContent('v4 · published');
        expect(latest).toHaveTextContent('Shorter intro');
        expect(latest).toHaveTextContent('nkrt');
        expect(screen.getByTestId('timeline-v3')).toHaveTextContent('Restored v1');
        expect(screen.getByTestId('timeline-v2')).toHaveTextContent('Changed by an admin');
        expect(screen.getByTestId('timeline-v2')).toHaveTextContent('System');
        expect(within(latest).queryByTestId('version-history-restore-4')).not.toBeInTheDocument();
    });

    test('two ticked versions compare, older to newer', async () => {
        renderHistory();
        await screen.findByTestId('timeline-v4');

        fireEvent.click(screen.getByTestId('version-history-pick-4'));
        fireEvent.click(screen.getByTestId('version-history-pick-2'));

        const compare = screen.getByTestId('version-history-compare');
        expect(compare).toHaveTextContent('v2 → v4');
        await waitFor(() => expect(screen.getByTestId('version-history-diff')).toHaveTextContent('steps: 2 3'));
        const diff = within(screen.getByTestId('version-history-diff'));
        expect(diff.getByText('3', { selector: 'ins' })).toBeInTheDocument();
        expect(diff.getByText('2', { selector: 'del' })).toBeInTheDocument();
    });

    test('Restore asks first when it would replace your draft, then opens the editor on it', async () => {
        (versioningService.getVersionHistory as jest.Mock).mockResolvedValue(page({ draft: { baseVersion: 4, rev: 6, updatedAt: 'now' } }));
        (versioningService.restoreVersion as jest.Mock).mockResolvedValue({ publishedVersion: 4, draft: { rev: 7 } });
        const onRestored = jest.fn();
        renderHistory({ onRestored });
        await screen.findByTestId('timeline-v4');
        expect(screen.getByTestId('version-history-draft')).toHaveTextContent('You have a draft from v4');

        fireEvent.click(screen.getByTestId('version-history-restore-3'));
        expect(screen.getByTestId('version-history-confirm-3')).toHaveTextContent('This replaces your draft with v3.');
        fireEvent.click(screen.getByTestId('version-history-restore-confirm-3'));

        await waitFor(() => expect(onRestored).toHaveBeenCalledWith(3));
        expect(versioningService.restoreVersion).toHaveBeenCalledWith('tok', 'agents', 'G1', { version: 3, rev: 6 });
    });

    test('with a draft, the published version can be restored over it, and the draft discarded', async () => {
        (versioningService.getVersionHistory as jest.Mock)
            .mockResolvedValueOnce(page({ draft: { baseVersion: 3, rev: 2, updatedAt: 'now' } }))
            .mockResolvedValueOnce(page());
        (versioningService.discardDraft as jest.Mock).mockResolvedValue({ publishedVersion: 4, draft: null });
        renderHistory();
        await screen.findByTestId('timeline-v4');
        expect(screen.getByTestId('version-history-restore-4')).toBeInTheDocument();

        fireEvent.click(screen.getByTestId('version-history-discard'));
        expect(screen.getByTestId('version-history-discard-confirm')).toHaveTextContent('Discard your draft? Its changes are lost.');
        fireEvent.click(within(screen.getByTestId('version-history-discard-confirm')).getByRole('button', { name: 'Discard' }));

        await waitFor(() => expect(screen.queryByTestId('version-history-draft')).not.toBeInTheDocument());
        expect(versioningService.discardDraft).toHaveBeenCalledWith('tok', 'agents', 'G1', 2);
        expect(screen.queryByTestId('version-history-restore-4')).not.toBeInTheDocument();
    });

    test('a reader can compare but not restore, and older versions load a page at a time', async () => {
        (versioningService.getVersionHistory as jest.Mock)
            .mockResolvedValueOnce(page())
            .mockResolvedValueOnce(page({
                versions: [{ version: 1, createdAt: '2026-12-01T10:00:00Z', authorId: 'CU1', reason: 'BASELINE' }],
                nextBefore: null,
            }));
        renderHistory({ editable: false });
        await screen.findByTestId('timeline-v4');
        expect(screen.queryByTestId('version-history-restore-3')).not.toBeInTheDocument();

        fireEvent.click(screen.getByTestId('version-history-more'));

        expect(await screen.findByTestId('timeline-v1')).toHaveTextContent('Before history was kept');
        expect(versioningService.getVersionHistory).toHaveBeenLastCalledWith('tok', 'agents', 'G1', 2, 50);
        expect(screen.queryByTestId('version-history-more')).not.toBeInTheDocument();
    });
});
