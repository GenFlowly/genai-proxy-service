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

        const dialog = await screen.findByTestId('attach-local-data-dialog')
        expect(screen.getByText('Sync this Mac?')).toBeInTheDocument()
        expect(dialog).toHaveTextContent('Your 3 conversations and 1 agent will sync to Neel K and show on every device you sign in to.')
        expect(dialog).toHaveTextContent("Keys are encrypted before they leave this Mac and can't be viewed on any device.")
        expect(dialog).toHaveTextContent('Not now keeps everything on this Mac only. You can sync later in Settings.')
        expect(screen.getByTestId('attach-local-data-keep')).toHaveTextContent('Not now')
        expect(screen.getByTestId('attach-local-data-attach')).toHaveTextContent('Sync')
    })

    test('instructions, parts and connectors count too, and a kind it has none of is left out', async () => {
        const { offer } = install()
        render(<AttachLocalDataDialog />)
        offer({ ...OFFER, instructions: 2, parts: 1, connectors: 2 })
        expect(await screen.findByTestId('attach-local-data-dialog')).toHaveTextContent('Your 3 conversations, 1 agent, 2 instructions, 1 part and 2 connectors will sync to Neel K')
    })

    test('an offer of instructions alone names only them', () => {
        expect(attachItems(i18n.t.bind(i18n), { conversations: 0, agents: 0, instructions: 4, parts: 0 })).toBe('4 instructions')
        expect(attachItems(i18n.t.bind(i18n), { conversations: 0, agents: 0, instructions: 0, parts: 0 })).toBe('0 conversations')
        expect(attachItems(i18n.t.bind(i18n), { conversations: 0, agents: 0, instructions: 0, parts: 0, connectors: 1 })).toBe('1 connector')
    })

    test('Sync moves the data through the Mac app, says so, and closes', async () => {
        const { sync, offer } = install()
        render(<AttachLocalDataDialog />)
        offer(OFFER)
        await userEvent.click(await screen.findByTestId('attach-local-data-attach'))

        expect(sync.attachLocalData).toHaveBeenCalledTimes(1)
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Synced with Neel K.', { acrossAccounts: true }))
        await waitFor(() => expect(screen.queryByTestId('attach-local-data-dialog')).not.toBeInTheDocument())
    })

    test('lists the keys that go up; with none to replace, Sync needs no more', async () => {
        const { sync, offer } = install()
        render(<AttachLocalDataDialog />)
        offer({ ...OFFER, connectors: 2, keys: [{ name: 'GitHub', replaces: false }, { name: 'Linear', replaces: false }] })

        expect(await screen.findByTestId('attach-local-data-keys')).toHaveTextContent('The keys for GitHub and Linear go up with it.')
        expect(screen.queryByTestId('attach-local-data-replace')).not.toBeInTheDocument()
        await userEvent.click(screen.getByTestId('attach-local-data-attach'))
        expect(sync.attachLocalData).toHaveBeenCalledTimes(1)
    })

    test('with keys alone it asks about them, and about nothing else', async () => {
        const { offer } = install()
        render(<AttachLocalDataDialog />)
        offer({ account: OFFER.account, conversations: 0, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0, keys: [{ name: 'OpenAI', replaces: false }, { name: 'Voyage', replaces: true }] })

        const dialog = await screen.findByTestId('attach-local-data-dialog')
        expect(dialog).toHaveTextContent('The keys for OpenAI and Voyage will sync to Neel K.')
        expect(dialog).toHaveTextContent("Replace the key for Voyage that Neel K already has with this Mac's.")
        expect(dialog).not.toHaveTextContent('conversations')
        expect(screen.queryByTestId('attach-local-data-keys')).not.toBeInTheDocument()
    })

    test('a Sync that stopped halfway, or came too early, says what helps', async () => {
        const { sync, offer } = install()
        render(<AttachLocalDataDialog />)
        offer(OFFER)
        sync.attachLocalData.mockRejectedValueOnce(new Error("Error invoking remote method 'unbiase:attach-local-data': Error: ATTACH_UNFINISHED"))
        await userEvent.click(await screen.findByTestId('attach-local-data-attach'))
        await waitFor(() => expect(showToast).toHaveBeenCalledWith("Syncing this Mac didn't finish. Press Sync again. If Sync isn't offered any more, check your connectors in Settings: where a key is missing or an old one, type it again.", { acrossAccounts: true }))
        expect(screen.getByTestId('attach-local-data-attach')).toBeEnabled()
        sync.attachLocalData.mockRejectedValueOnce(new Error("Error invoking remote method 'unbiase:attach-local-data': Error: ATTACH_KEYS_UNCHECKED"))
        await userEvent.click(screen.getByTestId('attach-local-data-attach'))
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('This Mac is still finding out which keys your account has. Try again in a moment.', { acrossAccounts: true }))
    })

    test('a key that replaces one the account has waits for an explicit yes before Sync (I-9 rule 9)', async () => {
        const { sync, offer } = install()
        render(<AttachLocalDataDialog />)
        offer({ ...OFFER, connectors: 1, keys: [{ name: 'GitHub', replaces: true }] })

        expect(await screen.findByTestId('attach-local-data-keys')).toHaveTextContent('The key for GitHub goes up with it.')
        expect(screen.getByTestId('attach-local-data-dialog')).toHaveTextContent("Replace the key for GitHub that Neel K already has with this Mac's.")
        expect(screen.getByTestId('attach-local-data-attach')).toBeDisabled()
        await userEvent.click(screen.getByTestId('attach-local-data-replace'))
        expect(screen.getByTestId('attach-local-data-attach')).toBeEnabled()
        await userEvent.click(screen.getByTestId('attach-local-data-attach'))
        expect(sync.attachLocalData).toHaveBeenCalledTimes(1)
    })

    test('Not now closes and tells the Mac app, moving nothing', async () => {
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

    test('a failed sync keeps the question up and shows the toast', async () => {
        const { sync, offer } = install()
        sync.attachLocalData.mockRejectedValue(new Error('refused'))
        render(<AttachLocalDataDialog />)
        offer(OFFER)
        await userEvent.click(await screen.findByTestId('attach-local-data-attach'))

        await waitFor(() => expect(showToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again.", { acrossAccounts: true }))
        expect(screen.getByTestId('attach-local-data-dialog')).toBeInTheDocument()
    })

    test('a refusal that carries a code shows its own words, not the generic toast', async () => {
        const { sync, offer } = install()
        sync.attachLocalData.mockRejectedValue(new Error("Error invoking remote method 'unbiase:attach-local-data': Error: PARTITION_BUSY"))
        render(<AttachLocalDataDialog />)
        offer(OFFER)
        await userEvent.click(await screen.findByTestId('attach-local-data-attach'))

        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Runs are still going on this Mac. Let them finish or stop them, then try again.', { acrossAccounts: true }))
        expect(screen.getByTestId('attach-local-data-dialog')).toBeInTheDocument()
    })

    test('a refusal over keys names them', async () => {
        const { sync, offer } = install()
        sync.attachLocalData.mockRejectedValue(new Error('Error invoking remote method \'unbiase:attach-local-data\': Error: {"keys":"Jira, OpenAI"} ATTACH_KEYS_UNREADABLE'))
        render(<AttachLocalDataDialog />)
        offer(OFFER)
        await userEvent.click(await screen.findByTestId('attach-local-data-attach'))

        await waitFor(() => expect(showToast).toHaveBeenCalledWith(expect.stringContaining("this Mac can't read the key for Jira, OpenAI"), { acrossAccounts: true }))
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
