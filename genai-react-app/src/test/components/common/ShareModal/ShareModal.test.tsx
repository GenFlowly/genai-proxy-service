import React from 'react';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import ShareModal from '../../../../components/common/ShareModal/ShareModal';
import { useAuth } from '../../../../context/AuthContext';
import { searchUserByUsername } from '../../../../services/userService';
import { blockUser } from '../../../../services/moderationService';

jest.mock('../../../../context/AuthContext', () => ({
    useAuth: jest.fn()
}));
jest.mock('../../../../services/userService');
jest.mock('../../../../services/moderationService', () => ({ blockUser: jest.fn() }));

const mockUseAuth0 = useAuth as jest.MockedFunction<typeof useAuth>;
const mockSearchUserByUsername = searchUserByUsername as jest.MockedFunction<typeof searchUserByUsername>;
const mockBlockUser = blockUser as jest.Mock;

describe('ShareModal Component', () => {
    beforeEach(() => {
        mockUseAuth0.mockReturnValue({
            getAccessTokenSilently: jest.fn().mockResolvedValue('mock-token'),
        } as any);
        mockSearchUserByUsername.mockResolvedValue(null);
    });

    afterEach(() => {
        jest.clearAllMocks();
    });

    it('renders correctly and defaults to PRIVATE', () => {
        render(<ShareModal isOpen={true} onClose={jest.fn()} onSave={jest.fn()} />);
        expect(screen.getByText('Share Options')).toBeInTheDocument();
        expect(screen.getByLabelText('Not shared (Private)')).toBeChecked();
    });

    it('shows specific section and searches when Specific mode is selected', async () => {
        render(<ShareModal isOpen={true} onClose={jest.fn()} onSave={jest.fn()} />);
        fireEvent.click(screen.getByLabelText('Share with only some users'));
        
        const input = screen.getByPlaceholderText('Search username...');
        fireEvent.change(input, { target: { value: 'user1' } });
        
        mockSearchUserByUsername.mockResolvedValueOnce([{ customerId: 'c1', username: 'user1', name: 'User One' }]);
        
        await waitFor(() => {
            expect(mockSearchUserByUsername).toHaveBeenCalledWith('mock-token', 'user1');
            expect(screen.getByText(/User One/)).toBeInTheDocument();
        });
        
        // Add user
        fireEvent.click(screen.getByText('user1'));
        
        expect(screen.getByText('Shared with:')).toBeInTheDocument();
        expect(screen.getByText('user1')).toBeInTheDocument();
    });

    it('calls onSave with selected mode and users', async () => {
        const handleSave = jest.fn();
        render(<ShareModal isOpen={true} onClose={jest.fn()} onSave={handleSave} />);
        
        fireEvent.click(screen.getByLabelText('Share with only some users'));
        
        const input = screen.getByPlaceholderText('Search username...');
        fireEvent.change(input, { target: { value: 'user1' } });
        
        mockSearchUserByUsername.mockResolvedValueOnce([{ customerId: 'c1', username: 'user1' }]);
        
        await waitFor(() => expect(screen.getByText('user1')).toBeInTheDocument());
        fireEvent.click(screen.getByText('user1'));
        
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        
        await waitFor(() => {
            expect(handleSave).toHaveBeenCalledWith('SPECIFIC', [{ customerId: 'c1', username: 'user1', role: 'VIEW' }], []);
        });
    });

    it('fetches shared users on load if entityId is provided', async () => {
        const fetchSharedUsers = jest.fn().mockResolvedValue([{ customerId: 'c2', username: 'user2', role: 'EDIT' }]);
        render(<ShareModal isOpen={true} onClose={jest.fn()} onSave={jest.fn()} entityId="inst-1" fetchSharedUsers={fetchSharedUsers} />);
        
        await waitFor(() => {
            expect(fetchSharedUsers).toHaveBeenCalledWith('inst-1');
            expect(screen.getByLabelText('Share with only some users')).toBeChecked();
            expect(screen.getByText('user2')).toBeInTheDocument();
        });
    });

    it("says when the list couldn't be loaded, and saves nothing until it is there", async () => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const fetchSharedUsers = jest.fn().mockRejectedValueOnce(new Error('network')).mockResolvedValue([{ customerId: 'c2', username: 'user2', role: 'EDIT' }]);
        const onClose = jest.fn();
        render(<ShareModal isOpen={true} onClose={onClose} onSave={jest.fn()} entityId="inst-1" fetchSharedUsers={fetchSharedUsers} />);
        expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();

        expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load who can open this.");
        expect(screen.queryByRole('radio')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        expect(onClose).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(await screen.findByText('user2')).toBeInTheDocument();
        expect(screen.getByLabelText('Share with only some users')).toBeChecked();
        expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled();
    });

    it('shows the list of the item it is open for, not a late one of another, and loads it anew each time', async () => {
        jest.spyOn(console, 'error').mockImplementation(() => undefined);
        const lists: Record<string, (users: object[]) => void> = {};
        const failures: Record<string, () => void> = {};
        const fetchSharedUsers = jest.fn((id: string) => new Promise<any>((resolve, reject) => { lists[id] = resolve; failures[id] = () => reject(new Error('network')); }));
        const dialog = (isOpen: boolean, entityId: string) => <ShareModal isOpen={isOpen} onClose={jest.fn()} onSave={jest.fn()} entityId={entityId} fetchSharedUsers={fetchSharedUsers} />;
        const { rerender } = render(dialog(true, 'first'));
        rerender(dialog(false, 'first'));
        rerender(dialog(true, 'second'));
        await act(async () => { failures.first(); });
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
        rerender(dialog(true, 'third'));
        await act(async () => { lists.third([{ customerId: 'c2', username: 'user2', role: 'EDIT' }]); });
        await act(async () => { lists.second([{ customerId: 'c1', username: 'user1', role: 'EDIT' }]); });
        expect(screen.getByText('user2')).toBeInTheDocument();
        expect(screen.queryByText('user1')).not.toBeInTheDocument();

        rerender(dialog(true, 'fourth'));
        await act(async () => { lists.fourth([]); });
        expect(screen.getByLabelText('Not shared (Private)')).toBeChecked();
        fireEvent.click(screen.getByLabelText('Share with only some users'));
        expect(screen.queryByText('user2')).not.toBeInTheDocument();

        rerender(dialog(false, 'fourth'));
        rerender(dialog(true, 'fourth'));
        expect(fetchSharedUsers).toHaveBeenCalledTimes(5);
        expect(screen.queryByRole('button', { name: 'Save' })).not.toBeInTheDocument();
    });

    it('keeps what is being typed when the parent re-renders with a new fetchSharedUsers', async () => {
        // A phone keyboard resizes the page, and the parent passes a fresh inline function on every render
        const fetchSharedUsers = jest.fn().mockResolvedValue([]);
        const { rerender } = render(
            <ShareModal isOpen={true} onClose={jest.fn()} onSave={jest.fn()} entityId="conv-1" fetchSharedUsers={id => fetchSharedUsers(id)} />
        );
        await waitFor(() => expect(screen.getByLabelText('Not shared (Private)')).toBeChecked());

        fireEvent.click(screen.getByLabelText('Share with only some users'));
        fireEvent.change(screen.getByPlaceholderText('Search username...'), { target: { value: 'ali' } });

        rerender(
            <ShareModal isOpen={true} onClose={jest.fn()} onSave={jest.fn()} entityId="conv-1" fetchSharedUsers={id => fetchSharedUsers(id)} />
        );

        expect(fetchSharedUsers).toHaveBeenCalledTimes(1);
        expect(screen.getByLabelText('Share with only some users')).toBeChecked();
        expect(screen.getByPlaceholderText('Search username...')).toHaveValue('ali');
        await waitFor(() => expect(mockSearchUserByUsername).toHaveBeenCalledWith('mock-token', 'ali'));
    });

    it('removes initial users when saving', async () => {
        const fetchSharedUsers = jest.fn().mockResolvedValue([{ customerId: 'c2', username: 'user2', role: 'EDIT' }]);
        const handleSave = jest.fn();
        render(<ShareModal isOpen={true} onClose={jest.fn()} onSave={handleSave} entityId="inst-1" fetchSharedUsers={fetchSharedUsers} />);
        
        await waitFor(() => expect(screen.getByText('user2')).toBeInTheDocument());
        
        // Remove user2
        fireEvent.click(screen.getByTestId('share-user-menu-c2'));
        fireEvent.click(screen.getByRole('menuitem', { name: 'Remove' }));
        expect(screen.queryByText('user2')).not.toBeInTheDocument();
        
        fireEvent.click(screen.getByLabelText('Not shared (Private)'));
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        
        await waitFor(() => {
            // mode, finalUsers, removedUsers
            expect(handleSave).toHaveBeenCalledWith('PRIVATE', [], [{ customerId: 'c2', username: 'user2', role: 'EDIT' }]);
        });
    });

    it('handles role changes', async () => {
        const fetchSharedUsers = jest.fn().mockResolvedValue([{ customerId: 'c2', username: 'user2', role: 'VIEW' }]);
        const handleSave = jest.fn();
        render(<ShareModal isOpen={true} onClose={jest.fn()} onSave={handleSave} entityId="inst-1" fetchSharedUsers={fetchSharedUsers} />);
        
        await waitFor(() => expect(screen.getByText('user2')).toBeInTheDocument());
        
        const select = screen.getByRole('combobox');
        fireEvent.change(select, { target: { value: 'EDIT' } });
        
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        await waitFor(() => {
            expect(handleSave).toHaveBeenCalledWith('SPECIFIC', [{ customerId: 'c2', username: 'user2', role: 'EDIT' }], []);
        });
    });

    it('handles search user API failure gracefully', async () => {
        render(<ShareModal isOpen={true} onClose={jest.fn()} onSave={jest.fn()} />);
        fireEvent.click(screen.getByLabelText('Share with only some users'));
        
        const input = screen.getByPlaceholderText('Search username...');
        fireEvent.change(input, { target: { value: 'errorUser' } });
        
        mockSearchUserByUsername.mockRejectedValueOnce(new Error('API failed'));
        
        await waitFor(() => {
            expect(mockSearchUserByUsername).toHaveBeenCalled();
            expect(screen.queryByText('Searching...')).not.toBeInTheDocument();
        });
    });

    it('clears search results when search term is less than 3 chars', async () => {
        render(<ShareModal isOpen={true} onClose={jest.fn()} onSave={jest.fn()} />);
        fireEvent.click(screen.getByLabelText('Share with only some users'));
        
        const input = screen.getByPlaceholderText('Search username...');
        fireEvent.change(input, { target: { value: 'user1' } });
        mockSearchUserByUsername.mockResolvedValueOnce([{ customerId: 'c1', username: 'user1' }]);
        
        await waitFor(() => expect(screen.getByText('user1')).toBeInTheDocument());
        
        fireEvent.change(input, { target: { value: 'us' } });
        await waitFor(() => expect(screen.queryByText('user1')).not.toBeInTheDocument());
    });

    it('can select PUBLIC or PRIVATE', () => {
        render(<ShareModal isOpen={true} onClose={jest.fn()} onSave={jest.fn()} />);
        
        fireEvent.click(screen.getByLabelText('Make public to everyone'));
        expect(screen.getByLabelText('Make public to everyone')).toBeChecked();
        
        fireEvent.click(screen.getByLabelText('Not shared (Private)'));
        expect(screen.getByLabelText('Not shared (Private)')).toBeChecked();
    });

    it('offers the public link as view-only and saves it as VIEW', async () => {
        const handleSave = jest.fn();
        render(<ShareModal isOpen={true} onClose={jest.fn()} onSave={handleSave} />);

        fireEvent.click(screen.getByLabelText('Make public to everyone'));

        expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
        expect(screen.getByTestId('share-public-role')).toHaveTextContent('View');

        fireEvent.click(screen.getByRole('button', { name: 'Save' }));

        await waitFor(() => {
            expect(handleSave).toHaveBeenCalledWith('PUBLIC', [{ customerId: 'PUBLIC', username: 'Public', role: 'VIEW' }], []);
        });
    });

    it('loads PUBLIC mode, and a link stored as EDIT saves back as VIEW', async () => {
        const handleSave = jest.fn();
        const fetchSharedUsers = jest.fn().mockResolvedValue([
            { customerId: 'PUBLIC', username: 'Public', role: 'EDIT' },
            { customerId: 'c2', username: 'user2', role: 'VIEW' }
        ]);
        render(<ShareModal isOpen={true} onClose={jest.fn()} onSave={handleSave} entityId="inst-1" fetchSharedUsers={fetchSharedUsers} />);

        await waitFor(() => {
            expect(fetchSharedUsers).toHaveBeenCalledWith('inst-1');
            expect(screen.getByLabelText('Make public to everyone')).toBeChecked();
        });
        expect(screen.queryByRole('combobox')).not.toBeInTheDocument();

        fireEvent.click(screen.getByRole('button', { name: 'Save' }));

        await waitFor(() => {
            expect(handleSave).toHaveBeenCalledWith(
                'PUBLIC',
                [{ customerId: 'PUBLIC', username: 'Public', role: 'VIEW' }],
                [{ customerId: 'c2', username: 'user2', role: 'VIEW' }]
            );
        });
    });

    describe('blocking a recipient', () => {
        const user = { customerId: 'c2', username: 'mara', role: 'VIEW' as const };
        const open = async () => {
            render(<ShareModal isOpen={true} onClose={jest.fn()} onSave={jest.fn()} entityId="e1" fetchSharedUsers={jest.fn().mockResolvedValue([user])} />);
            fireEvent.click(await screen.findByTestId('share-user-menu-c2'));
        };

        beforeEach(() => {
            mockBlockUser.mockReset();
        });

        it('asks first, then blocks and drops the person from the list', async () => {
            mockBlockUser.mockResolvedValue(undefined);
            await open();
            fireEvent.click(screen.getByTestId('share-user-block-c2'));
            expect(mockBlockUser).not.toHaveBeenCalled();
            fireEvent.click(screen.getByTestId('share-block-confirm-button'));
            await waitFor(() => expect(mockBlockUser).toHaveBeenCalledWith('mock-token', 'c2'));
            expect(await screen.findByText('Blocked @mara.')).toBeInTheDocument();
            expect(screen.queryByTestId('share-user-menu-c2')).not.toBeInTheDocument();
        });

        it('keeps the person when the block fails', async () => {
            jest.spyOn(console, 'error').mockImplementation(() => undefined);
            mockBlockUser.mockRejectedValue(new Error('nope'));
            await open();
            fireEvent.click(screen.getByTestId('share-user-block-c2'));
            fireEvent.click(screen.getByTestId('share-block-confirm-button'));
            expect(await screen.findByText("Couldn't block @mara. Please try again.")).toBeInTheDocument();
            expect(screen.getByTestId('share-user-menu-c2')).toBeInTheDocument();
        });

        it('can back out of the block and can still remove someone from the menu', async () => {
            await open();
            fireEvent.click(screen.getByTestId('share-user-block-c2'));
            fireEvent.click(screen.getAllByText('Cancel')[0]);
            expect(screen.queryByTestId('share-block-confirm')).not.toBeInTheDocument();
            fireEvent.click(screen.getByTestId('share-user-menu-c2'));
            fireEvent.click(screen.getByText('Remove'));
            expect(screen.queryByTestId('share-user-menu-c2')).not.toBeInTheDocument();
        });
    });

    it('links the content rules', () => {
        render(<ShareModal isOpen={true} onClose={jest.fn()} onSave={jest.fn()} />);
        expect(screen.getByRole('link', { name: 'content rules' })).toHaveAttribute('href', '/content-rules');
    });
});
