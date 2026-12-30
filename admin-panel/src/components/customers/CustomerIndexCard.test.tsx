import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../../api/client'
import fixture from '../../../../encoding-server/tests/fixtures/index_status.json'
import type { IndexStatus } from '../../models/customers.models'
import { callsTo, mockApi, MockRoute } from '../../test/fetchMock'
import { adminRoutes, freeCustomer } from '../../test/fixtures'
import { renderApp } from '../../test/renderApp'

const INDEX = `/api/v1/admin/customers/${freeCustomer.customerId}/index`
const REINDEX = `${INDEX}/reindex`

/** What the index answers, from the file its own tests read. */
const answer: IndexStatus = fixture.answer as IndexStatus
const idle = { mode: 'sync' as const, pending: 0, submitted: 0, overdue: 0, parked: 0, oldestAt: null }
const well: IndexStatus = {
    at: answer.at,
    kinds: { conversation: idle, memory: idle, instruction: idle, part: idle },
    holds: [],
    workers: {
        sweep: { at: answer.at, result: 'done' },
        poll: { at: answer.at, result: 'done' },
        embed_pending: { at: answer.at, result: 'done' },
    },
}

const open = (status: MockRoute, more: Record<string, MockRoute> = {}) => {
    const fetchMock = mockApi({ ...adminRoutes(), [`GET ${INDEX}`]: status, ...more })
    return { fetchMock, ...renderApp(`/customers/${freeCustomer.customerId}`) }
}

describe('the search index card', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('says what waits, what holds the customer up and how the last runs went', async () => {
        open({ body: { setUp: true, olderItemsUndecided: false, status: answer } })

        expect(await screen.findByTestId('customer-index-conversation')).toHaveTextContent('12 waiting · 340 at the provider · 1 given up')
        const card = within(screen.getByTestId('customer-index'))
        expect(card.getByText('Needs a look')).toBeInTheDocument()
        expect(card.getByTestId('customer-index-memory')).toHaveTextContent('Nothing waiting')
        expect(card.getByTestId('customer-index-instruction')).toHaveTextContent('2 waiting · 2 overdue')
        expect(card.getByTestId('customer-index-holds')).toHaveTextContent(/Provider: key rejected.*next try/)
        expect(card.getByTestId('customer-index-workers')).toHaveTextContent(/Batch jobs: failed .*, postgres unavailable/)
        expect(card.getByTestId('customer-index-workers')).toHaveTextContent('Embedding: not yet')
    })

    it('is up to date when nothing waits, and needs a look when a run is long ago', async () => {
        let status = well
        const { user } = open(() => ({ body: { setUp: true, olderItemsUndecided: false, status } }))
        expect(await screen.findByText('Up to date')).toBeInTheDocument()

        status = { ...well, workers: { ...well.workers, poll: { at: new Date(Date.parse(well.at) - 31 * 60_000).toISOString(), result: 'done' } } }
        await user.click(screen.getByTestId('customer-index-refresh'))
        expect(await within(screen.getByTestId('customer-index')).findByText('Needs a look')).toBeInTheDocument()
    })

    it('says that the index isn’t set up, with nothing to press', async () => {
        open({ body: { setUp: false, olderItemsUndecided: false } })

        expect(await screen.findByText('The search index isn’t set up here yet.')).toBeInTheDocument()
        expect(screen.queryByTestId('customer-reindex')).not.toBeInTheDocument()
        expect(screen.queryByTestId('customer-index-refresh')).not.toBeInTheDocument()
    })

    it('offers no reindex while the customer hasn’t chosen about their older items, and says why', async () => {
        open({ body: { setUp: true, olderItemsUndecided: true, status: well } })

        expect(await screen.findByTestId('customer-index-undecided')).toHaveTextContent('Only they can')
        expect(screen.getByTestId('customer-index-memory')).toBeInTheDocument()
        expect(screen.queryByTestId('customer-reindex')).not.toBeInTheDocument()
    })

    it('says when the index can’t be asked, and asks again', async () => {
        let away = true
        const { user } = open(() => away
            ? { status: 503, body: { error: 'The index can\'t be asked right now. Try again shortly.', code: 'ADMIN_INDEX_STATUS_UNAVAILABLE' } }
            : { body: { setUp: true, olderItemsUndecided: false, status: well } })

        expect(await screen.findByTestId('customer-index-error')).toHaveTextContent('The index can\'t be asked right now')
        away = false
        await user.click(screen.getByTestId('customer-index-refresh'))
        expect(await screen.findByText('Up to date')).toBeInTheDocument()
    })

    it('starts a reindex for this customer once the word is typed', async () => {
        const { user, fetchMock } = open({ body: { setUp: true, olderItemsUndecided: false, status: well } }, { [`POST ${REINDEX}`]: { status: 202, body: { status: 'accepted' } } })

        await user.click(await screen.findByTestId('customer-reindex'))
        expect(await screen.findByTestId('confirm-dialog')).toHaveTextContent('on their own key')
        expect(callsTo(fetchMock, 'POST', REINDEX)).toHaveLength(0)
        await user.type(screen.getByTestId('confirm-dialog-input'), 'REINDEX')
        await user.click(screen.getByTestId('confirm-dialog-confirm'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', REINDEX)).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', REINDEX)[0].body).toEqual({})
        expect(await screen.findByText(`Reindexing ${freeCustomer.email} in the background`)).toBeInTheDocument()
    })
})
