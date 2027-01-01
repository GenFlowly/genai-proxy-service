import React from 'react'
import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MacAccountCards, syncErrorText } from './MacAccountCards'
import { useToast } from '../../../../context/ToastContext'
import { installIdentityBridge, installMacBridge, removeMacBridge, renderSettingsPage } from '../../settingsTestUtils'
import type { HostIdentity, MacPartition, MacSyncBridge, MacSyncStatus } from '../../../../utils/macBridge'

jest.mock('../../../../context/ToastContext')

const mockUseToast = useToast as jest.Mock

const USER = { id: 'cus_1', name: 'Neel K', email: 'n@example.com', picture: 'https://img.example/n.png' }
const SIGNED_IN: HostIdentity = { mode: 'signedIn', user: USER }
const CACHED: HostIdentity = { mode: 'cached', user: USER }
const LOCAL: HostIdentity = { mode: 'local', user: { id: 'local', name: 'This Mac' } }

const IDLE: MacSyncStatus = {
    account: 'cus_1', phase: 'idle', online: true, lastSyncAt: '2026-12-22T10:00:00.000Z', pendingCount: 0, lastError: null, nextRetryAt: null,
    local: { conversations: 0, agents: 0, jobs: 0, instructions: 0, parts: 0 }, offer: null, detached: false,
}
const PARTITION: MacPartition = { id: 'cus_1', displayName: 'Neel K', attachedAt: null, current: true, counts: { conversations: 4, projects: 5, messages: 9, agents: 1, localAgents: 0, jobs: 2, instructions: 3, parts: 1 } }
const OTHER: MacPartition = { id: 'cus_2', displayName: 'Someone Else', attachedAt: null, current: false, counts: { conversations: 1, messages: 1, agents: 0, localAgents: 0, jobs: 0, instructions: 0, parts: 0 } }

type SyncCalls = Pick<MacSyncBridge, 'syncStatus' | 'syncNow' | 'attachLocalData' | 'dismissAttachOffer' | 'removeAccountData' | 'partitions' | 'onSyncStatus' | 'onAttachOffer'>

/** A Mac app with the identity and the sync calls, announcing `identity` and reporting `status`. */
function install(identity: HostIdentity, status: MacSyncStatus | null = IDLE, partitions: MacPartition[] = [PARTITION], overrides: Partial<SyncCalls> = {}) {
    const statusHandlers = new Set<(status: MacSyncStatus) => void>()
    const sync: SyncCalls = {
        syncStatus: jest.fn().mockResolvedValue(status ?? { ...IDLE, account: null, phase: 'signedOut' }),
        syncNow: jest.fn().mockResolvedValue({ ...IDLE, pendingCount: 0 }),
        attachLocalData: jest.fn().mockResolvedValue({ rows: 3 }),
        dismissAttachOffer: jest.fn().mockResolvedValue(undefined),
        removeAccountData: jest.fn().mockResolvedValue(undefined),
        partitions: jest.fn().mockResolvedValue(partitions),
        onSyncStatus: jest.fn().mockImplementation((handler: (status: MacSyncStatus) => void) => {
            statusHandlers.add(handler)
            return () => statusHandlers.delete(handler)
        }),
        onAttachOffer: jest.fn().mockReturnValue(() => undefined),
        ...overrides,
    }
    const bridge = installIdentityBridge(identity, { ...installMacBridge(), ...sync, version: 3 })
    return { bridge, sync, pushStatus: (next: MacSyncStatus) => statusHandlers.forEach(handler => handler(next)) }
}

describe('MacAccountCards', () => {
    const showToast = jest.fn()

    beforeEach(() => {
        jest.clearAllMocks()
        mockUseToast.mockReturnValue({ showToast })
    })

    afterEach(() => removeMacBridge())

    test('as This Mac: the identity, Sign in, what is not synced with Sync disabled, and no sync card', async () => {
        install(LOCAL, { ...IDLE, account: null, phase: 'signedOut', online: false, lastSyncAt: null, local: { conversations: 3, agents: 1, jobs: 2, instructions: 0, parts: 0 } }, [])
        renderSettingsPage(<MacAccountCards />)

        expect(await screen.findByTestId('mac-account-name')).toHaveTextContent('This Mac')
        expect(screen.getByTestId('mac-account-sign-in')).toBeInTheDocument()
        expect(screen.queryByTestId('mac-account-sign-out')).not.toBeInTheDocument()
        expect(screen.getByTestId('mac-account-local-row')).toHaveTextContent('3 conversations and 1 agent on this Mac not synced with an account')
        expect(screen.getByTestId('mac-account-local-row')).toHaveTextContent('Sign in to sync it with an account.')
        expect(screen.getByTestId('mac-account-attach')).toHaveTextContent('Sync')
        expect(screen.getByTestId('mac-account-attach')).toBeDisabled()
        expect(screen.queryByTestId('mac-account-sync')).not.toBeInTheDocument()
        expect(screen.getByTestId('mac-account-partitions')).toHaveTextContent('No account has data on this Mac yet.')
    })

    test('Sign in asks the Mac app, and the page follows the identity it then announces', async () => {
        const { bridge } = install(LOCAL, { ...IDLE, account: null, phase: 'signedOut' }, [])
        renderSettingsPage(<MacAccountCards />)

        await userEvent.click(await screen.findByTestId('mac-account-sign-in'))
        expect(bridge.signIn).toHaveBeenCalledTimes(1)
        bridge.identity.mockResolvedValue(SIGNED_IN)
        bridge.announce(SIGNED_IN)

        expect(await screen.findByTestId('mac-account-sign-out')).toBeInTheDocument()
        expect(screen.getByTestId('mac-account-name')).toHaveTextContent('Neel K')
        expect(screen.getByTestId('mac-account-email')).toHaveTextContent('n@example.com')
    })

    test('signed in: name, email and picture, the Signed in pill, the sync card with last sync, pending and no error, Sync now', async () => {
        const { sync } = install(SIGNED_IN, { ...IDLE, pendingCount: 2 })
        renderSettingsPage(<MacAccountCards />)

        expect(await screen.findByTestId('mac-account-name')).toHaveTextContent('Neel K')
        expect(screen.getByTestId('mac-account-signed-in')).toHaveTextContent('Signed in')
        expect(document.querySelector('img[src="https://img.example/n.png"]')).toBeInTheDocument()
        expect(screen.getByTestId('mac-account-phase')).toHaveTextContent('Up to date')
        expect(screen.getByTestId('mac-account-last-sync')).not.toHaveTextContent('Never')
        expect(screen.getByTestId('mac-account-pending')).toHaveTextContent('2')
        expect(screen.getByTestId('mac-account-last-error')).toHaveTextContent('None')
        expect(screen.getByTestId('mac-account-local')).toHaveTextContent('Everything on this Mac belongs to an account.')

        ;(sync.syncStatus as jest.Mock).mockResolvedValue({ ...IDLE, pendingCount: 0 })
        await userEvent.click(screen.getByTestId('mac-account-sync-now'))

        expect(sync.syncNow).toHaveBeenCalledTimes(1)
        await waitFor(() => expect(screen.getByTestId('mac-account-pending')).toHaveTextContent('0'))
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Synced.'))
    })

    test('in sync, it says how much is only on this Mac, and asks again once a later sync has ended', async () => {
        const { sync, pushStatus } = install(SIGNED_IN, IDLE, [{ ...PARTITION, unsynced: 2 }, { ...OTHER, unsynced: 9 }])
        renderSettingsPage(<MacAccountCards />)

        expect(await screen.findByTestId('mac-account-only-here')).toHaveTextContent(/^Only on this Mac.*2$/)

        act(() => pushStatus({ ...IDLE, pendingCount: 3 }))
        expect(screen.queryByTestId('mac-account-only-here')).not.toBeInTheDocument()

        ;(sync.partitions as jest.Mock).mockResolvedValue([{ ...PARTITION, unsynced: 1 }])
        act(() => pushStatus(IDLE))
        await waitFor(() => expect(screen.getByTestId('mac-account-only-here')).toHaveTextContent(/1$/))
    })

    test.each([0, null, undefined])('with %s things only on this Mac it says nothing of them', async unsynced => {
        install(SIGNED_IN, IDLE, [{ ...PARTITION, unsynced }])
        renderSettingsPage(<MacAccountCards />)

        expect(await screen.findByTestId('mac-account-pending')).toBeInTheDocument()
        expect(screen.queryByTestId('mac-account-only-here')).not.toBeInTheDocument()
    })

    test('a sync status the Mac app sends later replaces the shown one, with the error as the app’s wording', async () => {
        const { pushStatus } = install(SIGNED_IN)
        renderSettingsPage(<MacAccountCards />)
        await screen.findByTestId('mac-account-sync')

        pushStatus({ ...IDLE, phase: 'backoff', pendingCount: 5, lastError: 'SYNC_SERVER_ERROR' })

        await waitFor(() => expect(screen.getByTestId('mac-account-pending')).toHaveTextContent('5'))
        expect(screen.getByTestId('mac-account-phase')).toHaveTextContent('Retrying')
        expect(screen.getByTestId('mac-account-last-error')).toHaveTextContent('Unbiase AI had a problem. Trying again later.')
        pushStatus({ ...IDLE, phase: 'halted', lastError: 'DESKTOP_UPDATE_REQUIRED' })
        await waitFor(() => expect(screen.getByTestId('mac-account-phase')).toHaveTextContent('Update required'))
        expect(screen.getByTestId('mac-account-last-error')).toHaveTextContent('Update Unbiase Code to sync.')
        pushStatus({ ...IDLE, phase: 'halted', lastError: 'DESKTOP_UPDATE_REQUIRED', minimumVersion: '0.5.0' })
        await waitFor(() => expect(screen.getByTestId('mac-account-last-error')).toHaveTextContent('Update Unbiase Code to 0.5.0 or later to sync.'))
    })

    test('a sync that ends while the page is still being read is shown as ended, and Sync now can be pressed', async () => {
        const answers: ((partitions: MacPartition[]) => void)[] = []
        const partitions = jest.fn(() => new Promise<MacPartition[]>(resolve => { answers.push(resolve) }))
        const { pushStatus } = install(SIGNED_IN, { ...IDLE, phase: 'syncing' }, [], { partitions })
        renderSettingsPage(<MacAccountCards />)
        await waitFor(() => expect(partitions).toHaveBeenCalled())

        act(() => pushStatus(IDLE))
        expect(answers).toHaveLength(2)
        await act(async () => {
            answers[1]([{ ...PARTITION, unsynced: 1 }])
            answers[0]([{ ...PARTITION, unsynced: 7 }])
        })

        expect(await screen.findByTestId('mac-account-phase')).toHaveTextContent('Up to date')
        expect(screen.getByTestId('mac-account-sync-now')).toBeEnabled()
        expect(screen.getByTestId('mac-account-only-here')).toHaveTextContent(/1$/)
    })

    test('Sign out says which keys left this Mac when the Mac app reports some, and nothing otherwise (UA-636)', async () => {
        const { bridge } = install(SIGNED_IN)
        bridge.signOut.mockResolvedValue({ keysRemoved: 2 })
        renderSettingsPage(<MacAccountCards />)

        await userEvent.click(await screen.findByTestId('mac-account-sign-out'))
        await waitFor(() => expect(bridge.signOut).toHaveBeenCalled())
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Your keys for Neel K were removed from this Mac.', { acrossAccounts: true }))

        showToast.mockClear()
        bridge.signOut.mockResolvedValue(undefined)
        await userEvent.click(screen.getByTestId('mac-account-sign-out'))
        await waitFor(() => expect(bridge.signOut).toHaveBeenCalledTimes(2))
        expect(showToast).not.toHaveBeenCalled()
    })

    test('cached: the Offline pill, Sync now disabled, and a last sync that was never', async () => {
        install(CACHED, { ...IDLE, phase: 'offline', online: false, lastSyncAt: null, pendingCount: 3 })
        renderSettingsPage(<MacAccountCards />)

        expect(await screen.findByTestId('mac-account-offline')).toHaveTextContent('Offline')
        expect(screen.getByTestId('mac-account-phase')).toHaveTextContent('Offline')
        expect(screen.getByTestId('mac-account-last-sync')).toHaveTextContent('Never')
        expect(screen.getByTestId('mac-account-pending')).toHaveTextContent('3')
        expect(screen.getByTestId('mac-account-sync-now')).toBeDisabled()
        expect(screen.getByTestId('mac-account-sign-out')).toBeInTheDocument()
    })

    test('Sync asks the question that names the keys, and moves nothing itself', async () => {
        const { sync } = install(SIGNED_IN, { ...IDLE, local: { conversations: 2, agents: 1, jobs: 0, instructions: 0, parts: 0 } })
        const offerAttach = jest.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("Error invoking remote method 'unbiase:offer-attach': Error: ENGINE_STARTING"))
        ;(window as { unbiaseCode?: Partial<MacSyncBridge> }).unbiaseCode!.offerAttach = offerAttach
        renderSettingsPage(<MacAccountCards />)

        await userEvent.click(await screen.findByTestId('mac-account-attach'))
        expect(offerAttach).toHaveBeenCalledTimes(1)
        await waitFor(() => expect(screen.getByTestId('mac-account-attach')).toBeEnabled())
        expect(showToast).not.toHaveBeenCalled()
        await userEvent.click(screen.getByTestId('mac-account-attach'))
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Starting the engine…', { acrossAccounts: true }))
        expect(sync.attachLocalData).not.toHaveBeenCalled()
    })

    test('keys that are left on this Mac without anything else can still be synced', async () => {
        install(SIGNED_IN, { ...IDLE, local: { ...IDLE.local, vendorKeys: 1 } })
        const offerAttach = jest.fn().mockResolvedValue(undefined)
        ;(window as { unbiaseCode?: Partial<MacSyncBridge> }).unbiaseCode!.offerAttach = offerAttach
        renderSettingsPage(<MacAccountCards />)

        expect(await screen.findByTestId('mac-account-local-row')).toHaveTextContent('1 key on this Mac not synced with an account')
        await userEvent.click(screen.getByTestId('mac-account-attach'))
        expect(offerAttach).toHaveBeenCalledTimes(1)
    })

    test('in a Mac app that only syncs, Sync moves what is on this Mac to the account and says so', async () => {
        const { sync } = install(SIGNED_IN, { ...IDLE, local: { conversations: 2, agents: 1, jobs: 0, instructions: 0, parts: 0 } })
        sync.syncStatus = jest.fn().mockResolvedValueOnce({ ...IDLE, local: { conversations: 2, agents: 1, jobs: 0, instructions: 0, parts: 0 } }).mockResolvedValue(IDLE)
        ;(window as { unbiaseCode?: Partial<MacSyncBridge> }).unbiaseCode!.syncStatus = sync.syncStatus
        renderSettingsPage(<MacAccountCards />)

        const row = await screen.findByTestId('mac-account-local-row')
        expect(row).toHaveTextContent('2 conversations and 1 agent on this Mac not synced with an account')
        expect(row).not.toHaveTextContent('runs with it')
        await userEvent.click(screen.getByTestId('mac-account-attach'))

        expect(sync.attachLocalData).toHaveBeenCalledTimes(1)
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Synced with Neel K.', { acrossAccounts: true }))
        await waitFor(() => expect(screen.getByTestId('mac-account-local')).toHaveTextContent('Everything on this Mac belongs to an account.'))
    })

    test('a refused Sync says why when the Mac app names a code, else the generic toast', async () => {
        const { sync } = install(SIGNED_IN, { ...IDLE, local: { conversations: 2, agents: 1, jobs: 0, instructions: 0, parts: 0 } })
        sync.attachLocalData.mockRejectedValueOnce(new Error("Error invoking remote method 'unbiase:attach-local-data': Error: PARTITION_BUSY"))
            .mockRejectedValueOnce(new Error('Something else'))
        renderSettingsPage(<MacAccountCards />)

        await userEvent.click(await screen.findByTestId('mac-account-attach'))
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Runs are still going on this Mac. Let them finish or stop them, then try again.', { acrossAccounts: true }))
        await userEvent.click(await screen.findByTestId('mac-account-attach'))
        await waitFor(() => expect(showToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again.", { acrossAccounts: true }))
    })

    test('a Mac whose only data of its own is connectors lists them, with Sync, and the runs it has with the rest', async () => {
        const onlyConnectors = { conversations: 0, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 2 }
        const { sync } = install(SIGNED_IN, { ...IDLE, local: onlyConnectors })
        sync.syncStatus = jest.fn().mockResolvedValueOnce({ ...IDLE, local: onlyConnectors }).mockResolvedValue(IDLE)
        ;(window as { unbiaseCode?: Partial<MacSyncBridge> }).unbiaseCode!.syncStatus = sync.syncStatus
        const { unmount } = renderSettingsPage(<MacAccountCards />)

        const row = await screen.findByTestId('mac-account-local-row')
        expect(row).toHaveTextContent('2 connectors on this Mac not synced with an account')
        expect(screen.getByTestId('mac-account-attach')).toBeEnabled()
        await userEvent.click(screen.getByTestId('mac-account-attach'))
        expect(sync.attachLocalData).toHaveBeenCalledTimes(1)
        unmount()

        install(SIGNED_IN, { ...IDLE, local: { conversations: 1, agents: 0, jobs: 1, instructions: 2, parts: 0, connectors: 1 } })
        renderSettingsPage(<MacAccountCards />)
        const mixed = await screen.findByTestId('mac-account-local-row')
        expect(mixed).toHaveTextContent('1 conversation, 2 instructions and 1 connector on this Mac not synced with an account')
        expect(mixed).toHaveTextContent('1 run with it')
    })

    test('the accounts with data on this Mac: Remove… asks first with the counts, then deletes that account’s data', async () => {
        const { sync } = install(SIGNED_IN, IDLE, [PARTITION, OTHER])
        sync.partitions = jest.fn().mockResolvedValueOnce([PARTITION, OTHER]).mockResolvedValue([PARTITION])
        ;(window as { unbiaseCode?: Partial<MacSyncBridge> }).unbiaseCode!.partitions = sync.partitions
        renderSettingsPage(<MacAccountCards />)

        expect(await screen.findByTestId('mac-account-partition-cus_1')).toHaveTextContent('Current')
        expect(screen.getByTestId('mac-account-partition-cus_1')).toHaveTextContent('4 conversations, 5 projects, 1 agents, 3 instructions, 1 parts, 2 runs')
        expect(screen.getByTestId('mac-account-partition-cus_2')).toHaveTextContent('1 conversations, 0 projects, 0 agents, 0 instructions, 0 parts, 0 runs')
        await userEvent.click(screen.getByTestId('mac-account-remove-cus_2'))
        const dialog = screen.getByTestId('mac-account-remove-dialog')
        expect(dialog).toHaveTextContent('Deletes the 1 conversations, 0 projects, 0 agents, 0 instructions, 0 parts and 0 runs this account has on this Mac.')
        expect(dialog).not.toHaveTextContent('You will be signed out.')
        expect(sync.removeAccountData).not.toHaveBeenCalled()

        await userEvent.click(screen.getByTestId('mac-account-remove-confirm'))

        expect(sync.removeAccountData).toHaveBeenCalledWith('cus_2')
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Removed from this Mac.', { acrossAccounts: true }))
        await waitFor(() => expect(screen.queryByTestId('mac-account-partition-cus_2')).not.toBeInTheDocument())
    })

    test('an account the Mac app has no counts for right now is listed and removed without numbers', async () => {
        const { sync } = install(SIGNED_IN, IDLE, [{ ...OTHER, counts: null }])
        renderSettingsPage(<MacAccountCards />)

        expect(await screen.findByTestId('mac-account-partition-cus_2')).toHaveTextContent('Someone Else')
        expect(screen.getByTestId('mac-account-partition-cus_2')).not.toHaveTextContent('conversations')
        await userEvent.click(screen.getByTestId('mac-account-remove-cus_2'))
        const dialog = screen.getByTestId('mac-account-remove-dialog')
        expect(dialog).toHaveTextContent('Deletes everything this account has on this Mac. What is in the cloud stays')
        expect(dialog).not.toHaveTextContent('0 ')
        await userEvent.click(screen.getByTestId('mac-account-remove-confirm'))
        expect(sync.removeAccountData).toHaveBeenCalledWith('cus_2')
    })

    test('an account removed while the engine can’t start: the page says that the engine’s part goes later', async () => {
        install(SIGNED_IN, IDLE, [OTHER], { removeAccountData: jest.fn().mockResolvedValue({ later: true }) })
        renderSettingsPage(<MacAccountCards />)
        await userEvent.click(await screen.findByTestId('mac-account-remove-cus_2'))
        await userEvent.click(screen.getByTestId('mac-account-remove-confirm'))
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Removed. What the engine keeps is deleted as soon as it starts again.', { acrossAccounts: true }))
    })

    test('removing the account in use warns of the sign-out; a detached account shows the gone notice', async () => {
        install(SIGNED_IN, { ...IDLE, detached: true })
        renderSettingsPage(<MacAccountCards />)

        expect(await screen.findByTestId('mac-account-detached')).toHaveTextContent('This account is gone from the server. Its data stays on this Mac until you remove it.')
        expect(screen.getByTestId('mac-account-gone-cus_1')).toHaveTextContent('Gone from the server')
        await userEvent.click(screen.getByTestId('mac-account-remove-cus_1'))
        expect(screen.getByTestId('mac-account-remove-dialog')).toHaveTextContent('You will be signed out.')
    })

    test('a bridge call that fails shows the toast and leaves the page standing', async () => {
        const { sync } = install(SIGNED_IN, { ...IDLE, pendingCount: 1 })
        sync.syncNow = jest.fn().mockRejectedValue(new Error('Refused'))
        ;(window as { unbiaseCode?: Partial<MacSyncBridge> }).unbiaseCode!.syncNow = sync.syncNow
        renderSettingsPage(<MacAccountCards />)

        await userEvent.click(await screen.findByTestId('mac-account-sync-now'))

        await waitFor(() => expect(showToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again.", { acrossAccounts: false }))
        expect(screen.getByTestId('mac-account-pending')).toHaveTextContent('1')
    })

    test('when the Mac app cannot be read, says so with Try again', async () => {
        const { bridge } = install(SIGNED_IN)
        bridge.identity.mockRejectedValueOnce(new Error('gone')).mockResolvedValue(SIGNED_IN)
        renderSettingsPage(<MacAccountCards />)

        expect(await screen.findByTestId('mac-account-error')).toHaveTextContent('Couldn\'t read the account on this Mac.')
        await userEvent.click(screen.getByTestId('mac-account-retry'))
        expect(await screen.findByTestId('mac-account-name')).toHaveTextContent('Neel K')
    })

    test('in a Mac app older than host identities, shows nothing', () => {
        installMacBridge()
        renderSettingsPage(<MacAccountCards />)
        expect(screen.queryAllByTestId(/^mac-account/)).toHaveLength(0)
    })

    test('an unknown error code is shown as the code itself', () => {
        expect(syncErrorText('SYNC_UNREACHABLE')).toBe("Unbiase AI couldn't be reached.")
        expect(syncErrorText('SOMETHING_NEW')).toBe('SOMETHING_NEW')
    })
})
