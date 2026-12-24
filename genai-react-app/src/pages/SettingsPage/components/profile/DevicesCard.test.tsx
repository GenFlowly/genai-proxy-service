import React from 'react'
import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { DevicesCard } from './DevicesCard'
import { useAuth } from '../../../../context/AuthContext'
import { useToast } from '../../../../context/ToastContext'
import { listDevices, revokeDevice } from '../../../../services/devicesService'
import { withQueryClient } from '../../../../test/utils/queryWrapper'
import { renderSettingsPage } from '../../settingsTestUtils'
import type { CustomerDevice } from '../../../../models/devices.models'

jest.mock('../../../../context/AuthContext')
jest.mock('../../../../context/ToastContext')
jest.mock('../../../../services/devicesService')

const mockUseAuth = useAuth as jest.Mock
const mockUseToast = useToast as jest.Mock
const mockListDevices = listDevices as jest.Mock
const mockRevokeDevice = revokeDevice as jest.Mock

const STUDIO: CustomerDevice = {
    id: '7f1c2d3e-4a5b-4c6d-8e9f-0a1b2c3d4e5f', name: 'Studio', appVersion: '0.4.0',
    registeredAt: '2026-11-02T09:00:00Z', lastSeenAt: '2026-12-20T15:30:00Z', revokedAt: null, current: true,
}
const AIR: CustomerDevice = {
    id: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', name: 'Air', appVersion: '0.3.9',
    registeredAt: '2026-12-01T09:00:00Z', lastSeenAt: '2026-12-02T09:00:00Z', revokedAt: null, current: false,
}
const OLD: CustomerDevice = { ...AIR, id: '11111111-2222-4333-8444-555555555555', name: 'Old iMac', revokedAt: '2026-12-10T09:00:00Z' }

describe('DevicesCard', () => {
    const showToast = jest.fn()
    let seq = 0

    beforeEach(() => {
        jest.clearAllMocks()
        seq += 1
        mockUseAuth.mockReturnValue({ customerId: `cust-${seq}`, isAuthenticated: true, getAccessTokenSilently: jest.fn().mockResolvedValue('tok') })
        mockUseToast.mockReturnValue({ showToast })
    })

    test('lists each Mac with its version, dates and access, marking this Mac', async () => {
        mockListDevices.mockResolvedValue({ devices: [STUDIO, AIR, OLD] })
        renderSettingsPage(withQueryClient(<DevicesCard />))

        const table = await screen.findByTestId('devices-table')
        expect(mockListDevices).toHaveBeenCalledWith('tok')
        expect(within(table).getByText('Studio')).toBeInTheDocument()
        expect(within(table).getByText('Air')).toBeInTheDocument()
        expect(within(table).getByText('0.4.0')).toBeInTheDocument()
        expect(within(table).getAllByText('0.3.9')).toHaveLength(2)
        expect(within(table).getByText(/Nov 2, 2026/)).toBeInTheDocument()
        expect(within(table).getByText(/Dec 20/)).toBeInTheDocument()
        expect(screen.getByTestId(`device-current-${STUDIO.id}`)).toHaveTextContent('This Mac')
        expect(screen.queryByTestId(`device-current-${AIR.id}`)).not.toBeInTheDocument()
        expect(screen.getByTestId(`device-revoke-${STUDIO.id}`)).toBeInTheDocument()
        expect(screen.getByTestId(`device-revoke-${AIR.id}`)).toBeInTheDocument()
        expect(screen.getByTestId(`device-revoked-${OLD.id}`)).toHaveTextContent('Revoked')
        expect(screen.queryByTestId(`device-revoke-${OLD.id}`)).not.toBeInTheDocument()
    })

    test('Revoke asks first, with the exact warning, then revokes and shows the Mac as revoked', async () => {
        mockListDevices.mockResolvedValue({ devices: [STUDIO, AIR] })
        mockRevokeDevice.mockResolvedValue({ ...AIR, revokedAt: '2026-12-24T10:00:00Z' })
        renderSettingsPage(withQueryClient(<DevicesCard />))

        await userEvent.click(await screen.findByTestId(`device-revoke-${AIR.id}`))
        const dialog = screen.getByTestId('device-revoke-dialog')
        expect(screen.getByText('Revoke Air?')).toBeInTheDocument()
        expect(dialog).toHaveTextContent('Revoking stops new keys reaching it and removes its keys the next time it connects. If the Mac is lost, also change your keys with each provider.')
        expect(mockRevokeDevice).not.toHaveBeenCalled()

        await userEvent.click(screen.getByTestId('device-revoke-confirm'))

        await waitFor(() => expect(mockRevokeDevice).toHaveBeenCalledWith('tok', AIR.id))
        expect(showToast).toHaveBeenCalledWith('Air was revoked.')
        await waitFor(() => expect(screen.getByTestId(`device-revoked-${AIR.id}`)).toHaveTextContent('Revoked'))
        expect(screen.queryByTestId(`device-revoke-${AIR.id}`)).not.toBeInTheDocument()
        expect(screen.getByTestId(`device-revoke-${STUDIO.id}`)).toBeInTheDocument()
        expect(screen.queryByTestId('device-revoke-dialog')).not.toBeInTheDocument()
    })

    test('Cancel keeps the Mac as it is', async () => {
        mockListDevices.mockResolvedValue({ devices: [AIR] })
        renderSettingsPage(withQueryClient(<DevicesCard />))

        await userEvent.click(await screen.findByTestId(`device-revoke-${AIR.id}`))
        await userEvent.click(screen.getByText('Cancel'))

        expect(screen.queryByTestId('device-revoke-dialog')).not.toBeInTheDocument()
        expect(mockRevokeDevice).not.toHaveBeenCalled()
        expect(screen.getByTestId(`device-revoke-${AIR.id}`)).toBeInTheDocument()
    })

    test('a refused revoke shows the server’s reason and keeps the Mac', async () => {
        mockListDevices.mockResolvedValue({ devices: [AIR] })
        mockRevokeDevice.mockRejectedValue(new Error("No Mac '0a1b…' is registered on this account."))
        renderSettingsPage(withQueryClient(<DevicesCard />))

        await userEvent.click(await screen.findByTestId(`device-revoke-${AIR.id}`))
        await userEvent.click(screen.getByTestId('device-revoke-confirm'))

        await waitFor(() => expect(showToast).toHaveBeenCalledWith("No Mac '0a1b…' is registered on this account."))
        expect(screen.getByTestId(`device-revoke-${AIR.id}`)).toBeInTheDocument()
    })

    test('no Macs is one line', async () => {
        mockListDevices.mockResolvedValue({ devices: [] })
        renderSettingsPage(withQueryClient(<DevicesCard />))

        expect(await screen.findByText('No Mac is signed in to this account.')).toBeInTheDocument()
        expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument()
    })

    test('a list that cannot be loaded is one line with Try again', async () => {
        mockListDevices.mockRejectedValueOnce(new Error('down')).mockResolvedValue({ devices: [AIR] })
        renderSettingsPage(withQueryClient(<DevicesCard />))

        expect(await screen.findByTestId('devices-error')).toHaveTextContent("Couldn't load your devices.")
        await userEvent.click(screen.getByTestId('devices-retry'))
        expect(await screen.findByText('Air')).toBeInTheDocument()
    })
})
