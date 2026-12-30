import React from 'react'
import { screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MacSearchSettings, phaseKey, searchErrorText } from './MacSearchSettings'
import { useToast } from '../../../../context/ToastContext'
import { installMacBridge, removeMacBridge, renderSettingsPage } from '../../settingsTestUtils'
import type { MacSearchBridge, MacSearchModel, MacSearchStatus } from '../../../../utils/macBridge'

jest.mock('../../../../context/ToastContext')

const mockUseToast = useToast as jest.Mock

const GRANITE: MacSearchModel = { id: 'granite-embedding-small-english-r2', dims: 384, sizeBytes: 54 * 1024 * 1024, origin: 'bundled', active: true }
const QWEN: MacSearchModel = { id: 'qwen3-embedding-0.6b', dims: 1024, sizeBytes: 600 * 1024 * 1024, origin: 'downloaded', active: false }

const UP_TO_DATE: MacSearchStatus = {
    phase: 'idle',
    pausedBy: [],
    chunks: { indexed: 120, total: 120, byKind: { turn: { indexed: 100, total: 100 }, message: { indexed: 15, total: 15 }, note: { indexed: 5, total: 5 } } },
    model: { ...GRANITE, ready: true },
    models: [GRANITE, QWEN],
    progress: null,
    lastIndexedAt: '2026-12-22T10:00:00.000Z',
    lastError: null,
}

type SearchCalls = Pick<MacSearchBridge, 'searchStatus' | 'indexNow' | 'pauseIndexing' | 'resumeIndexing' | 'setActiveModel' | 'onSearchStatus' | 'getEmbeddingSetting' | 'setEmbeddingSetting'>

/** A Mac app with the search calls, reporting `status`. */
function install(status: MacSearchStatus | Error = UP_TO_DATE, overrides: Partial<SearchCalls> = {}) {
    const handlers = new Set<(status: MacSearchStatus) => void>()
    const calls: SearchCalls = {
        searchStatus: status instanceof Error ? jest.fn().mockRejectedValue(status) : jest.fn().mockResolvedValue(status),
        indexNow: jest.fn().mockResolvedValue(undefined),
        pauseIndexing: jest.fn().mockResolvedValue({ ...UP_TO_DATE, phase: 'paused', pausedBy: ['user'] }),
        resumeIndexing: jest.fn().mockResolvedValue(UP_TO_DATE),
        setActiveModel: jest.fn().mockResolvedValue({ ...UP_TO_DATE, chunks: { ...UP_TO_DATE.chunks, indexed: 0 }, model: { ...QWEN, active: true, ready: false }, models: [{ ...GRANITE, active: false }, { ...QWEN, active: true }] }),
        onSearchStatus: jest.fn().mockImplementation((handler: (status: MacSearchStatus) => void) => {
            handlers.add(handler)
            return () => handlers.delete(handler)
        }),
        ...overrides,
    }
    installMacBridge({ ...calls, version: 3 } as never)
    return { calls, push: (next: MacSearchStatus) => handlers.forEach(handler => handler(next)) }
}

describe('MacSearchSettings', () => {
    const showToast = jest.fn()

    beforeEach(() => {
        jest.clearAllMocks()
        mockUseToast.mockReturnValue({ showToast })
    })

    afterEach(() => removeMacBridge())

    test('up to date: the counts in all and per kind, the last time, the phase, the models with the active one loaded', async () => {
        install()
        renderSettingsPage(<MacSearchSettings />)

        expect(await screen.findByTestId('mac-search-indexed')).toHaveTextContent('120 of 120 chunks')
        expect(screen.getByRole('heading', { level: 1, name: 'Search' })).toBeInTheDocument()
        expect(screen.getAllByTestId('mac-search-phase')[0]).toHaveTextContent('Up to date')
        expect(screen.getByTestId('mac-search-kind-turn')).toHaveTextContent('100 of 100')
        expect(screen.getByTestId('mac-search-kind-message')).toHaveTextContent('15 of 15')
        expect(screen.getByTestId('mac-search-kind-note')).toHaveTextContent('5 of 5')
        expect(screen.getByTestId('mac-search-last-indexed')).not.toHaveTextContent('Never')
        expect(screen.queryByTestId('mac-search-progress')).not.toBeInTheDocument()
        expect(screen.queryByTestId('mac-search-last-error')).not.toBeInTheDocument()
        expect(screen.getByTestId('mac-search-model-granite-embedding-small-english-r2')).toHaveTextContent('54 MB · Comes with the app · 384d')
        expect(screen.getByTestId('mac-search-model-granite-embedding-small-english-r2')).toHaveTextContent('Active')
        expect(screen.getByTestId('mac-search-model-loaded')).toBeInTheDocument()
        expect(screen.getByTestId('mac-search-model-qwen3-embedding-0.6b')).toHaveTextContent('600 MB · Downloaded · 1024d')
        expect(screen.getByTestId('mac-search-use-qwen3-embedding-0.6b')).toBeInTheDocument()
        expect(screen.queryByTestId('mac-search-use-granite-embedding-small-english-r2')).not.toBeInTheDocument()
        expect(screen.getByTestId('mac-search-index-now')).toBeEnabled()
        expect(screen.getByTestId('mac-search-pause')).toBeInTheDocument()
    })

    test('embedding: the progress with its bar and time left, Index now disabled, and a status the app sends later replaces it', async () => {
        const { push } = install({ ...UP_TO_DATE, phase: 'embedding', chunks: { ...UP_TO_DATE.chunks, indexed: 40 }, progress: { done: 40, total: 80, ratePerMinute: 400, etaSeconds: 150 }, lastIndexedAt: null })
        renderSettingsPage(<MacSearchSettings />)

        expect(await screen.findByTestId('mac-search-progress')).toHaveTextContent('40 of 80 chunks · about 3 min left')
        expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '40')
        expect(screen.getAllByTestId('mac-search-phase')[0]).toHaveTextContent('Embedding…')
        expect(screen.getByTestId('mac-search-last-indexed')).toHaveTextContent('Never')
        expect(screen.getByTestId('mac-search-index-now')).toBeDisabled()
        expect(screen.getByTestId('mac-search-index-now')).toHaveTextContent('Indexing…')

        push({ ...UP_TO_DATE, phase: 'embedding', progress: { done: 79, total: 80, ratePerMinute: 400, etaSeconds: 1 } })
        await waitFor(() => expect(screen.getByTestId('mac-search-progress')).toHaveTextContent('79 of 80 chunks · almost done'))
        push(UP_TO_DATE)
        await waitFor(() => expect(screen.queryByTestId('mac-search-progress')).not.toBeInTheDocument())
        expect(screen.getByTestId('mac-search-index-now')).toBeEnabled()
    })

    test('Index now asks the Mac app and says so; a refusal shows the toast', async () => {
        const { calls } = install()
        renderSettingsPage(<MacSearchSettings />)

        await userEvent.click(await screen.findByTestId('mac-search-index-now'))
        expect(calls.indexNow).toHaveBeenCalledTimes(1)
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Indexing started.'))

        ;(calls.indexNow as jest.Mock).mockRejectedValueOnce(new Error('refused'))
        await userEvent.click(screen.getByTestId('mac-search-index-now'))
        await waitFor(() => expect(showToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again."))
    })

    test('Pause and Resume: paused by you shows Resume and disables Index now; paused for a job keeps Pause', async () => {
        const { calls, push } = install()
        renderSettingsPage(<MacSearchSettings />)

        await userEvent.click(await screen.findByTestId('mac-search-pause'))
        expect(calls.pauseIndexing).toHaveBeenCalledTimes(1)
        expect(await screen.findByTestId('mac-search-resume')).toBeInTheDocument()
        expect(screen.getByTestId('mac-search-paused-user')).toHaveTextContent('Paused by you')
        expect(screen.getAllByTestId('mac-search-phase')[0]).toHaveTextContent('Paused')
        expect(screen.getByTestId('mac-search-index-now')).toBeDisabled()

        await userEvent.click(screen.getByTestId('mac-search-resume'))
        expect(calls.resumeIndexing).toHaveBeenCalledTimes(1)
        expect(await screen.findByTestId('mac-search-pause')).toBeInTheDocument()

        push({ ...UP_TO_DATE, phase: 'paused', pausedBy: ['battery', 'job'], chunks: { ...UP_TO_DATE.chunks, indexed: 60 } })
        expect(await screen.findByTestId('mac-search-paused-job')).toHaveTextContent('Paused while a coding job runs')
        expect(screen.getByTestId('mac-search-paused-battery')).toHaveTextContent('Paused on battery')
        expect(screen.getByTestId('mac-search-pause')).toBeInTheDocument()
    })

    test('Use switches the model: the app answers the new status, and the page says which model it now uses', async () => {
        const { calls } = install()
        renderSettingsPage(<MacSearchSettings />)

        await userEvent.click(await screen.findByTestId('mac-search-use-qwen3-embedding-0.6b'))
        expect(calls.setActiveModel).toHaveBeenCalledWith('qwen3-embedding-0.6b')
        await waitFor(() => expect(showToast).toHaveBeenCalledWith('Now using qwen3-embedding-0.6b.'))
        await waitFor(() => expect(screen.getByTestId('mac-search-indexed')).toHaveTextContent(/^0 of 120 chunks$/))
        expect(screen.getByTestId('mac-search-model-qwen3-embedding-0.6b')).toHaveTextContent('Active')
        expect(screen.getByTestId('mac-search-use-granite-embedding-small-english-r2')).toBeInTheDocument()
        expect(screen.queryByTestId('mac-search-model-loaded')).not.toBeInTheDocument()
        expect(showToast).toHaveBeenCalledWith('Now using qwen3-embedding-0.6b.')
        expect(screen.getAllByTestId('mac-search-phase')[0]).toHaveTextContent('Waiting')
    })

    test("the account's embedding key: off until the person turns it on, and the switch shows what the app answered", async () => {
        const getEmbeddingSetting = jest.fn().mockResolvedValue({ useAccountKey: false, hasKey: true })
        const setEmbeddingSetting = jest.fn().mockImplementation(async (useAccountKey: boolean) => ({ useAccountKey, hasKey: true }))
        install(UP_TO_DATE, { getEmbeddingSetting, setEmbeddingSetting })
        renderSettingsPage(<MacSearchSettings />)

        const toggle = await screen.findByRole('switch', { name: /Use my embedding key on this Mac/ })
        expect(toggle).not.toBeChecked()
        expect(screen.getByText('Costs tokens; history is re-embedded.')).toBeInTheDocument()
        await userEvent.click(toggle)
        expect(setEmbeddingSetting).toHaveBeenCalledWith(true)
        await waitFor(() => expect(screen.getByRole('switch', { name: /Use my embedding key on this Mac/ })).toBeChecked())

        setEmbeddingSetting.mockRejectedValueOnce(new Error('refused'))
        await userEvent.click(screen.getByRole('switch', { name: /Use my embedding key on this Mac/ }))
        await waitFor(() => expect(showToast).toHaveBeenCalledWith("The Mac app couldn't do that. Please try again."))
        expect(screen.getByRole('switch', { name: /Use my embedding key on this Mac/ })).toBeChecked()
    })

    test.each([
        ['This Mac, which has no account', async () => null],
        ['an account without an embedding key here', async () => ({ useAccountKey: false, hasKey: false })],
        ['a Mac app that cannot say', async () => Promise.reject(new Error('older engine'))],
        ['an older Mac app', undefined],
    ])('no switch for %s', async (_, getEmbeddingSetting) => {
        install(UP_TO_DATE, { getEmbeddingSetting })
        renderSettingsPage(<MacSearchSettings />)

        expect(await screen.findByTestId('mac-search-indexed')).toBeInTheDocument()
        expect(screen.queryByRole('switch')).not.toBeInTheDocument()
    })

    test("offline with a provider's model: the page says search is by words only", async () => {
        const { push } = install({ ...UP_TO_DATE, semantic: 'paused_offline' })
        renderSettingsPage(<MacSearchSettings />)

        expect(await screen.findByTestId('mac-search-offline')).toHaveTextContent('Offline: search is by words only')
        push({ ...UP_TO_DATE, semantic: 'ready' })
        await waitFor(() => expect(screen.queryByTestId('mac-search-offline')).not.toBeInTheDocument())
    })

    test('an error from the app shows in its own words, and no model says so', async () => {
        install({ ...UP_TO_DATE, model: null, models: [], chunks: { ...UP_TO_DATE.chunks, indexed: 0 }, lastError: 'SEARCH_MODEL_LOAD_FAILED' })
        renderSettingsPage(<MacSearchSettings />)

        expect(await screen.findByTestId('mac-search-last-error')).toHaveTextContent("The embedding model couldn't be loaded. Search is by words until it can.")
        expect(screen.getByTestId('mac-search-no-model')).toHaveTextContent('No embedding model is installed. Search is by words only.')
        expect(searchErrorText('SOMETHING_ELSE')).toBe('SOMETHING_ELSE')
        expect(phaseKey({ ...UP_TO_DATE, chunks: { ...UP_TO_DATE.chunks, indexed: 3 } })).toBe('settingsPage.macSearch.phase.idle')
        expect(phaseKey({ ...UP_TO_DATE, phase: 'indexing' })).toBe('settingsPage.macSearch.phase.indexing')
    })

    test('a status the app cannot read shows the error with Try again, which reads it again', async () => {
        const { calls } = install(new Error('no index'))
        renderSettingsPage(<MacSearchSettings />)

        expect(await screen.findByTestId('mac-search-error')).toHaveTextContent("Couldn't read the search index on this Mac.")
        ;(calls.searchStatus as jest.Mock).mockResolvedValue(UP_TO_DATE)
        await userEvent.click(screen.getByTestId('mac-search-retry'))
        expect(await screen.findByTestId('mac-search-indexed')).toHaveTextContent('120 of 120 chunks')
    })

    test('a Mac app without the search calls is asked to update', async () => {
        installMacBridge()
        renderSettingsPage(<MacSearchSettings />)

        expect(await screen.findByTestId('mac-search-update')).toHaveTextContent('Update Unbiase Code to search what is on this Mac.')
    })

    test('on a phone the knowledge goes to the header and the status is the phase', async () => {
        install()
        const setHeader = jest.fn()
        renderSettingsPage(<MacSearchSettings />, { narrow: true, shell: { setHeader } })

        await screen.findByTestId('mac-search-indexed')
        await waitFor(() => expect(setHeader).toHaveBeenCalledWith(expect.objectContaining({ statusText: 'Up to date', hasKnowledge: true })))
    })
})
