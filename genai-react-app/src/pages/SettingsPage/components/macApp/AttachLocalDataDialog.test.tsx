import React from 'react'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AttachLocalDataDialog, attachItems } from './AttachLocalDataDialog'
import i18n from '../../../../i18n'
import { useToast } from '../../../../context/ToastContext'
import { installIdentityBridge, installMacBridge, removeMacBridge } from '../../settingsTestUtils'
import type { MacAttachOffer, MacSyncStatus } from '../../../../utils/macBridge'

jest.mock('../../../../context/ToastContext')

const mockUseToast = useToast as jest.Mock

const OFFER: MacAttachOffer = { account: { id: 'cus_1', name: 'Neel K' }, conversations: 3, agents: 1, jobs: 2, instructions: 0, parts: 0 }
const STATUS: MacSyncStatus = {
    account: 'cus_1', phase: 'idle', online: true, lastSyncAt: null, pendingCount: 0, lastError: null, nextRetryAt: null,
    local: { conversations: 3, agents: 1, jobs: 2, instructions: 0, parts: 0 }, offer: null, detached: false,
}

function install(status: MacSyncStatus = STATUS) {
    const handlers = new Set<(offer: MacAttachOffer) => void>()
    const sync = {
        syncStatus: jest.fn().mockResolvedValue(status),
        syncNow: jest.fn(),
        attachLocalData: jest.fn().mockResolvedValue({ rows: 6 }),
        dismissAttachOffer: jest.fn().mockResolvedValue(undefined),
        removeAccountData: jest.fn(),
        partitions: jest.fn().mockResolvedValue([]),
        onSyncStatus: jest.fn().mockReturnValue(() => undefined),
        onAttachOffer: jest.fn().mockImplementation((handler: (offer: MacAttachOffer) => void) => {
            handlers.add(handler)
            return () => handlers.delete(handler)
        }),
    }
    installIdentityBridge({ mode: 'signedIn', user: OFFER.account }, { ...installMacBridge(), ...sync, version: 3 })
    return { sync, offer: (next: MacAttachOffer) => handlers.forEach(handler => handler(next)) }
}

describe('AttachLocalDataDialog', () => {
    const showToast = jest.fn()

    beforeEach(() => {
        jest.clearAllMocks()
        mockUseToast.mockReturnValue({ showToast })
    })

    afterEach(() => removeMacBridge())

    test('shows nothing until the Mac app offers, then asks with the counts and the account', async () => {
        const { offer } = install()
        render(<AttachLocalDataDialog />)
        await waitFor(() => expect(screen.queryByTestId('attach-local-data-dialog')).not.toBeInTheDocument())

        offer(OFFER)

        expect(await screen.findByTestId('attach-local-data-dialog')).toHaveTextContent('Attach the 3 conversations and 1 agent on this Mac to Neel K?')
    })

    test('instructions and parts count too, and a kind it has none of is left out', async () => {
        const { offer } = install()
        render(<AttachLocalDataDialog />)
        offer({ ...OFFER, instructions: 2, parts: 1 })
        expect(await screen.findByTestId('attach-local-data-dialog')).toHaveTextContent('Attach the 3 conversations, 1 agent, 2 instructions and 1 part on this Mac to Neel K?')
    })

    test('an offer of instructions alone names only them', () => {
        expect(attachItems(i18n.t.bind(i18n), { conversations: 0, agents: 0, instructions: 4, parts: 0 })).toBe('4 instructions')
        expect(attachItems(i18n.t.bind(i18n), { conversations: 0, agents: 0, instructions: 0, parts: 0 })).toBe('0 conversations')
    })

    test('Attach moves the data through the Mac app, says so, and closes', async () => {
        const { sync, offer } = install()
        render(<AttachLocalDataDialog />)
        offer(OFFER)
        await userEvent.click(await screen.findByTestId('attach-local-data-attach'))

        expect(sync.attachLocalData).toHaveBeenCalledTimes(1)
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Attached to Neel K.'))
        await waitFor(() => expect(screen.queryByTestId('attach-local-data-dialog')).not.toBeInTheDocument())
    })

    test('Keep apart closes and tells the Mac app, moving nothing', async () => {
        const { sync, offer } = install()
        render(<AttachLocalDataDialog />)
        offer(OFFER)
        await userEvent.click(await screen.findByTestId('attach-local-data-keep'))

        expect(sync.dismissAttachOffer).toHaveBeenCalledTimes(1)
        expect(sync.attachLocalData).not.toHaveBeenCalled()
        await waitFor(() => expect(screen.queryByTestId('attach-local-data-dialog')).not.toBeInTheDocument())
    })

    test('an offer the Mac app still carries when the page opens is shown too', async () => {
        install({ ...STATUS, offer: OFFER })
        render(<AttachLocalDataDialog />)
        expect(await screen.findByTestId('attach-local-data-dialog')).toHaveTextContent('Neel K')
    })

    test('a failed attach keeps the question up and shows the toast', async () => {
        const { sync, offer } = install()
        sync.attachLocalData.mockRejectedValue(new Error('refused'))
        render(<AttachLocalDataDialog />)
        offer(OFFER)
        await userEvent.click(await screen.findByTestId('attach-local-data-attach'))

        await waitFor(() => expect(showToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again."))
        expect(screen.getByTestId('attach-local-data-dialog')).toBeInTheDocument()
    })

    test('renders nothing outside the Mac app or in one older than the sync', () => {
        const { container } = render(<AttachLocalDataDialog />)
        expect(container).toBeEmptyDOMElement()
        installMacBridge()
        const { container: older } = render(<AttachLocalDataDialog />)
        expect(older).toBeEmptyDOMElement()
    })
})
