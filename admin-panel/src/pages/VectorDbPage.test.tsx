import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { adminRoutes, keyList, systemKey } from '../test/fixtures'
import { callsTo, mockApi } from '../test/fetchMock'
import { positionedAncestor } from '../test/layout'
import { renderApp } from '../test/renderApp'
import table from '../components/AdminTable.module.css'

const CLUSTERS = 'GET /api/v1/admin/system-api-keys?kind=VECTOR_DB'
const ops = (requestCount: number) => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, requestCount, costUsd: 0 })

const freeCluster = systemKey({
    keyId: 'SAK5a1b2c3d4e5f',
    kind: 'VECTOR_DB',
    label: 'zilliz-free-01',
    aiVendor: 'zilliz',
    keyLast4: 'c4e1',
    endpointHint: 'in03-7…cloud.zilliz.com',
    assignedCustomers: 940,
    collectionCount: 5,
    rowCount: 1_204_000,
    capacityCheckedAt: '2026-12-16T03:00:00Z',
    usage: { last30Days: ops(260_500), monthToDate: ops(120_000) },
})
const emptyPaid = systemKey({
    keyId: 'SAK5b1b2c3d4e5f',
    kind: 'VECTOR_DB',
    label: 'zilliz-paid-01',
    aiVendor: 'zilliz',
    tier: 'PAID',
    keyLast4: '9a0b',
    endpointHint: 'in03-b…cloud.zilliz.com',
    assignedCustomers: 0,
    collectionCount: 0,
    rowCount: 0,
    status: 'STANDBY',
    usage: { last30Days: ops(0), monthToDate: ops(0) },
})

const usageOf = (keyId: string) => ({
    body: {
        keyId,
        days: 30,
        from: '2026-11-17',
        to: '2026-12-16',
        totals: ops(260_500),
        daily: [{ date: '2026-12-16', totals: ops(9_000) }],
        byModel: [{ model: 'insert', totals: ops(48_100) }, { model: 'search', totals: ops(212_400) }],
    },
})

function routes(extra = {}) {
    return {
        ...adminRoutes(),
        [CLUSTERS]: keyList('VECTOR_DB', [freeCluster, emptyPaid]),
        [`GET /api/v1/admin/system-api-keys/${freeCluster.keyId}/usage?days=30`]: usageOf(freeCluster.keyId),
        [`GET /api/v1/admin/system-api-keys/${emptyPaid.keyId}/usage?days=30`]: usageOf(emptyPaid.keyId),
        ...extra,
    }
}

describe('the Vector DB page', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('lists the clusters with tier, endpoint hint, customers, capacity and operations', async () => {
        mockApi(routes())
        renderApp('/system-api-keys/vector-db')

        expect(await screen.findByRole('heading', { level: 1, name: 'Vector DB' })).toBeInTheDocument()
        expect(await screen.findByTestId('clusters-count')).toHaveTextContent('2 clusters')
        expect(screen.getByTestId('clusters-capacity')).toHaveTextContent('940 customers · 1.2M rows')
        expect(screen.getByTestId('clusters-card')).toHaveTextContent('1 active1 on standby')

        const row = screen.getByTestId(`cluster-row-${freeCluster.keyId}`)
        expect(row).toHaveTextContent('zilliz-free-01')
        expect(row).toHaveTextContent('token …c4e1')
        expect(row).toHaveTextContent('FREE')
        expect(row).toHaveTextContent('in03-7…cloud.zilliz.com')
        expect(row).toHaveTextContent('940 customers')
        expect(row).toHaveTextContent('1.2M rows · 5 collections')
        expect(row).toHaveTextContent('260,500 ops')
        expect(screen.getByTestId(`cluster-primary-${emptyPaid.keyId}`)).toHaveTextContent('Activate')
    })

    it('scrolls only a wide cluster table sideways, never the card that holds the Add and Rotate forms', async () => {
        mockApi(routes())
        const { user } = renderApp('/system-api-keys/vector-db')

        const card = await screen.findByTestId('clusters-card')
        const clusterTable = within(card).getByRole('table')
        const scrollBox = clusterTable.parentElement as HTMLElement
        expect(scrollBox).toHaveClass(table.scroll)
        expect(getComputedStyle(scrollBox).overflowX).toBe('auto')
        expect(positionedAncestor(within(clusterTable).getByText('Actions'))).toBe(scrollBox)

        await user.click(within(card).getByTestId('add-cluster-card'))
        expect(scrollBox).not.toContainElement(within(card).getByTestId('add-cluster-form'))
        await user.click(within(card).getByTestId(`cluster-primary-${freeCluster.keyId}`))
        expect(scrollBox).not.toContainElement(within(card).getByTestId(`rotate-token-form-${freeCluster.keyId}`))
    })

    it('shows the selected cluster in the dock, and keeps Retire off while customers are on it', async () => {
        mockApi(routes())
        const { user } = renderApp('/system-api-keys/vector-db')

        expect(await screen.findByTestId('cluster-dock-endpoint')).toHaveTextContent('in03-7…cloud.zilliz.com')
        expect(screen.getByTestId('cluster-dock-customers')).toHaveTextContent('940 customers')
        expect(await screen.findByTestId('cluster-dock-by-op')).toHaveTextContent('search 212,400insert 48,100')
        expect(screen.getByTestId('cluster-dock-retire')).toBeDisabled()
        expect(screen.getByTestId('cluster-dock-retire-note')).toBeInTheDocument()

        await user.click(screen.getByTestId(`cluster-row-${emptyPaid.keyId}`))
        expect(await screen.findByTestId('cluster-dock-status')).toHaveTextContent('On standby: no new customers')
        expect(screen.getByTestId('cluster-dock-retire')).toBeEnabled()
    })

    it('adds a cluster with its endpoint and token, which go only into the request', async () => {
        const created = systemKey({ keyId: 'SAK5c1b2c3d4e5f', kind: 'VECTOR_DB', label: 'zilliz-free-02', aiVendor: 'zilliz', endpointHint: 'in03-c…cloud.zilliz.com' })
        const fetchMock = mockApi(routes({ 'POST /api/v1/admin/system-api-keys': { status: 201, body: created } }))
        const { user } = renderApp('/system-api-keys/vector-db')

        await user.click(await screen.findByTestId('add-cluster'))
        const form = screen.getByTestId('add-cluster-form')
        expect(within(form).getByTestId('add-cluster-save')).toBeDisabled()
        await user.type(within(form).getByTestId('add-cluster-endpoint'), 'https://in03-secret.serverless.gcp-us-west1.cloud.zilliz.com')
        await user.type(within(form).getByTestId('add-cluster-token'), 'zilliz-token-123456')
        await user.click(within(form).getByTestId('add-cluster-save'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/admin/system-api-keys')).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', '/api/v1/admin/system-api-keys')[0].body).toEqual({
            kind: 'VECTOR_DB',
            aiVendor: 'zilliz',
            endpoint: 'https://in03-secret.serverless.gcp-us-west1.cloud.zilliz.com',
            apiKey: 'zilliz-token-123456',
            tier: 'FREE',
        })
        expect(await screen.findByText('zilliz-free-02 connected and active')).toBeInTheDocument()
        await waitFor(() => expect(screen.queryByTestId('add-cluster-form')).not.toBeInTheDocument())
        expect(document.body.textContent).not.toContain('in03-secret')
        expect(document.body.textContent).not.toContain('zilliz-token-123456')
    })

    it('names each tier option of the Add cluster form by its own label for screen readers', async () => {
        mockApi(routes())
        const { user } = renderApp('/system-api-keys/vector-db')

        await user.click(await screen.findByTestId('add-cluster'))
        const tiers = within(screen.getByTestId('add-cluster-form')).getByRole('group', { name: 'Tier' })
        expect(within(tiers).getAllByRole('button').map((option) => option.getAttribute('aria-label'))).toEqual(['Toggle FREE', 'Toggle PAID', 'Toggle Any'])
        expect(within(tiers).getByRole('button', { name: 'Toggle FREE' })).toHaveAttribute('aria-pressed', 'true')
    })

    it('rotates a cluster’s token in place', async () => {
        const fetchMock = mockApi(routes({
            [`POST /api/v1/admin/system-api-keys/${freeCluster.keyId}/rotate`]: {
                status: 201,
                body: { key: { ...freeCluster, keyLast4: '7d7d' }, previous: freeCluster },
            },
        }))
        const { user } = renderApp('/system-api-keys/vector-db')

        await user.click(await screen.findByTestId(`cluster-primary-${freeCluster.keyId}`))
        const form = screen.getByTestId(`rotate-token-form-${freeCluster.keyId}`)
        expect(within(form).getByTestId('rotate-token-note')).toHaveTextContent('keeps its endpoint, tier, collections and 940 customers')
        await user.type(within(form).getByTestId('rotate-token-input'), 'zilliz-new-token-77d7d')
        await user.click(within(form).getByTestId('rotate-token-save'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', `/api/v1/admin/system-api-keys/${freeCluster.keyId}/rotate`)).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', `/api/v1/admin/system-api-keys/${freeCluster.keyId}/rotate`)[0].body)
            .toEqual({ apiKey: 'zilliz-new-token-77d7d', graceDays: 0 })
        expect(await screen.findByText('zilliz-free-01 now uses the token ending …7d7d')).toBeInTheDocument()
    })

    it('shows the proxy’s refusal when a cluster can’t be retired', async () => {
        const fetchMock = mockApi(routes({
            [`POST /api/v1/admin/system-api-keys/${emptyPaid.keyId}/retire`]: {
                status: 409,
                body: { error: 'This cluster still holds 12 row(s), so it can\'t be retired', code: 'ADMIN_VECTOR_DB_CLUSTER_NOT_EMPTY', params: { rows: '12' } },
                headers: { 'X-Request-Id': 'req-retire' },
            },
        }))
        const { user } = renderApp('/system-api-keys/vector-db')

        await user.click(await screen.findByTestId(`cluster-row-${emptyPaid.keyId}`))
        await user.click(await screen.findByTestId('cluster-dock-retire'))
        await user.type(screen.getByTestId('confirm-dialog-input'), 'RETIRE')
        await user.click(screen.getByTestId('confirm-dialog-confirm'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', `/api/v1/admin/system-api-keys/${emptyPaid.keyId}/retire`)).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', `/api/v1/admin/system-api-keys/${emptyPaid.keyId}/retire`)[0].body).toEqual({ now: true })
        expect(await screen.findByText(/still holds 12 row\(s\)/)).toBeInTheDocument()
    })

    it('says so when there is no cluster', async () => {
        mockApi(routes({ [CLUSTERS]: keyList('VECTOR_DB', []) }))
        renderApp('/system-api-keys/vector-db')

        expect(await screen.findByTestId('clusters-empty')).toHaveTextContent('No cluster. PAYGO customers have no knowledge base')
    })
})
