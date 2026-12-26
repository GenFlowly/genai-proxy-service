import React from 'react'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { BlockedUsersList } from '../../../../components/common/BlockedUsersList/BlockedUsersList'
import { getBlockedUsers, unblock } from '../../../../services/moderationService'

jest.mock('../../../../context/AuthContext', () => ({
    useAuth: () => ({ customerId: 'CU1', isAuthenticated: true, getAccessTokenSilently: jest.fn().mockResolvedValue('token') }),
}))
jest.mock('../../../../services/moderationService', () => ({
    ...jest.requireActual('../../../../services/moderationService'),
    getBlockedUsers: jest.fn(),
    unblock: jest.fn(),
}))

const mockList = getBlockedUsers as jest.Mock
const mockUnblock = unblock as jest.Mock

const renderList = () =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <BlockedUsersList />
        </QueryClientProvider>
    )

describe('BlockedUsersList', () => {
    beforeEach(() => {
        mockList.mockReset()
        mockUnblock.mockReset()
        jest.spyOn(console, 'error').mockImplementation(() => undefined)
    })

    test('says so when nobody is blocked', async () => {
        mockList.mockResolvedValue([])
        renderList()
        expect(await screen.findByTestId('blocked-users-empty')).toBeInTheDocument()
    })

    test('lists people and removes one on Unblock', async () => {
        mockList.mockResolvedValue([
            { customerId: 'CU2', username: 'mara', name: 'Mara K', blockedAt: '2026-11-01T10:00:00Z' },
            { customerId: 'CU3', name: 'Sam O', blockedAt: '2026-11-02T10:00:00Z' },
            { customerId: 'CU4', blockedAt: '2026-11-03T10:00:00Z' },
        ])
        mockUnblock.mockResolvedValue(undefined)
        renderList()
        expect(await screen.findByText('@mara')).toBeInTheDocument()
        expect(screen.getByText('Sam O')).toBeInTheDocument()
        expect(screen.getByText('Unknown user')).toBeInTheDocument()

        fireEvent.click(screen.getByTestId('unblock-CU2'))
        await waitFor(() => expect(screen.queryByText('@mara')).not.toBeInTheDocument())
        expect(mockUnblock).toHaveBeenCalledWith('token', expect.objectContaining({ customerId: 'CU2' }))
        expect(screen.getByText('Unblocked @mara.')).toBeInTheDocument()
    })

    test('a block made from a shared item shows the name, no id, and is lifted by the item (F-50)', async () => {
        const byItem = { name: 'Mara K', blockedAt: '2026-11-01T10:00:00Z', entityType: 'CONVERSATION', entityId: 'conv-1' }
        mockList.mockResolvedValue([byItem])
        mockUnblock.mockResolvedValue(undefined)
        renderList()
        expect(await screen.findByText('Mara K')).toBeInTheDocument()

        fireEvent.click(screen.getByTestId('unblock-CONVERSATION:conv-1'))
        await waitFor(() => expect(screen.queryByText('Mara K')).not.toBeInTheDocument())
        expect(mockUnblock).toHaveBeenCalledWith('token', byItem)
    })

    test("a block made from a shared item, listed with the item's stand-in for its id, shows the name, never the stand-in", async () => {
        const byItem = { customerId: 'item:CONVERSATION:conv-1', name: 'Mara K', blockedAt: '2026-11-01T10:00:00Z', entityType: 'CONVERSATION', entityId: 'conv-1' }
        mockList.mockResolvedValue([byItem, { customerId: 'CU3', name: 'Sam O', blockedAt: '2026-11-02T10:00:00Z' }])
        mockUnblock.mockResolvedValue(undefined)
        renderList()
        expect(await screen.findByText('Mara K')).toBeInTheDocument()
        expect(screen.getByTestId('blocked-users')).not.toHaveTextContent('item:')

        fireEvent.click(screen.getByTestId('unblock-item:CONVERSATION:conv-1'))
        await waitFor(() => expect(screen.queryByText('Mara K')).not.toBeInTheDocument())
        expect(mockUnblock).toHaveBeenCalledWith('token', byItem)
        expect(screen.getByText('Sam O')).toBeInTheDocument()
    })

    test('keeps the person and says so when Unblock fails', async () => {
        mockList.mockResolvedValue([{ customerId: 'CU2', username: 'mara', blockedAt: '2026-11-01T10:00:00Z' }])
        mockUnblock.mockRejectedValue(new Error('nope'))
        renderList()
        fireEvent.click(await screen.findByTestId('unblock-CU2'))
        expect(await screen.findByText("Couldn't unblock @mara. Please try again.")).toBeInTheDocument()
        expect(screen.getByText('@mara')).toBeInTheDocument()
    })

    test('offers a retry when the list fails to load', async () => {
        mockList.mockRejectedValueOnce(new Error('nope')).mockResolvedValue([])
        renderList()
        expect(await screen.findByRole('alert')).toBeInTheDocument()
        fireEvent.click(screen.getByText('Try again'))
        expect(await screen.findByTestId('blocked-users-empty')).toBeInTheDocument()
    })
})
