import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { shortDate } from '../lib/format'
import { adminRoutes, keyList, openaiFreeKey, openReport, systemKey, voyageFreeKey } from '../test/fixtures'
import { callsTo, failure, mockApi, pending } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

const LLM_KEYS = 'GET /api/v1/admin/system-api-keys?kind=LLM'
const EMBEDDING_KEYS = 'GET /api/v1/admin/system-api-keys?kind=EMBEDDING'

const allKeysSet = keyList('LLM', [
    openaiFreeKey,
    systemKey({ keyId: 'SAK2a1b2c3d4e5f', label: 'anthropic-any-01', aiVendor: 'anthropic', tier: 'ANY' }),
    systemKey({ keyId: 'SAK3a1b2c3d4e5f', label: 'gemini-paid-01', aiVendor: 'gemini', tier: 'PAID' }),
])

const titleMapping = (enabled: boolean, mapped: boolean) => ({
    requestType: 'MEMORY_EXTRACTION',
    displayName: 'Learn about User',
    effectiveSource: mapped ? 'DDB' : 'UNRESOLVED',
    ddbEntry: { scope: 'SYSTEM', requestType: 'MEMORY_EXTRACTION', mapKey: 'memory', graphId: 'GRPTITLE', enabled, updatedBy: 'alex@genflowly.com', updatedAt: '2026-12-12T09:00:00Z' },
})

const tile = (key: string) => screen.getByTestId(`overview-tile-${key}`)

describe('the Overview page', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('opens the panel with a tile per area, each linking to its page', async () => {
        mockApi(adminRoutes())
        const { user } = renderApp('/')

        expect(await screen.findByRole('heading', { level: 1, name: 'Overview' })).toBeInTheDocument()
        await waitFor(() => expect(tile('system-keys')).toHaveTextContent('System keys1 of 3'))
        expect(tile('system-keys')).toHaveTextContent('Anthropic, Gemini not set')
        expect(tile('vendors')).toHaveTextContent('Vendors visible2 of 3Allowlist saved')
        await waitFor(() => expect(tile('open-reports')).toHaveTextContent('Open reports3'))
        expect(tile('default-actions')).toHaveTextContent('Default actions1 of 1All mapped')
        await waitFor(() => expect(tile('agents')).toHaveTextContent('Agents2'))
        expect(tile('instructions')).toHaveTextContent('Instructions1Public')

        expect(tile('system-keys')).toHaveAttribute('href', '/system-api-keys')
        expect(tile('vendors')).toHaveAttribute('href', '/vendor-allowlist')
        expect(tile('default-actions')).toHaveAttribute('href', '/mappings')
        expect(tile('agents')).toHaveAttribute('href', '/default-agents')
        expect(tile('instructions')).toHaveAttribute('href', '/instructions')
        await user.click(tile('open-reports'))
        expect(await screen.findByRole('heading', { level: 1, name: 'Reports' })).toBeInTheDocument()
    })

    it('lists what needs an admin: invalid and missing keys, actions that are off, open reports', async () => {
        mockApi({
            ...adminRoutes(),
            [LLM_KEYS]: keyList('LLM', [
                openaiFreeKey,
                systemKey({ keyId: 'SAK2a1b2c3d4e5f', label: 'anthropic-any-01', aiVendor: 'anthropic', status: 'INVALID', invalidAt: '2026-12-14T08:00:00Z' }),
            ]),
            [EMBEDDING_KEYS]: keyList('EMBEDDING', [{ ...voyageFreeKey, status: 'INVALID' }]),
            'GET /api/v1/admin/vendor-allowlist': { body: { configured: false, vendors: [{ id: 'openai', displayName: 'OpenAI', native: true, allowed: false }] } },
            'GET /api/v1/admin/request-agent-map': { body: { entries: [titleMapping(false, false)] } },
        })
        const { user } = renderApp('/overview')

        const card = await screen.findByTestId('overview-attention')
        expect(await within(card).findByText('The Anthropic key anthropic-any-01 is invalid')).toBeInTheDocument()
        expect(within(card).getByText(`Anthropic refused it on ${shortDate('2026-12-14T08:00:00Z')}. PAYGO customers can’t use it until it is replaced.`)).toBeInTheDocument()
        expect(await within(card).findByText('The Voyage key voyage-free-01 is invalid')).toBeInTheDocument()
        expect(within(card).getByText('Gemini is visible without a platform key')).toBeInTheDocument()
        expect(within(card).getByText('Learn about User is disabled')).toBeInTheDocument()
        expect(await within(card).findByText('3 open reports')).toBeInTheDocument()
        expect(within(card).getByText(`Oldest from @mira_k on ${shortDate(openReport.createdAt)} · Harassment or bullying`)).toBeInTheDocument()
        expect(screen.getByTestId('overview-attention-count')).toHaveTextContent('5 need attention')
        expect(tile('system-keys')).toHaveTextContent('1 of 3Anthropic invalid')
        expect(screen.getByTestId('overview-attention-action-key-invalid-SAK1a1b2c3d4e5f')).toBeInTheDocument()
        expect(screen.getByTestId('overview-serving-MEMORY_EXTRACTION')).toHaveTextContent('Title maker · disabled by alex@genflowly.com')
        expect(tile('default-actions')).toHaveTextContent('0 of 1Learn about User is off')

        await user.click(screen.getByTestId('overview-attention-action-action-off-MEMORY_EXTRACTION'))
        expect(await screen.findByRole('heading', { level: 1, name: 'Default actions' })).toBeInTheDocument()
    })

    it('says all clear when nothing needs attention', async () => {
        mockApi({
            ...adminRoutes(),
            [LLM_KEYS]: allKeysSet,
            'GET /api/v1/admin/reports': { body: { reports: [], openCount: 0 } },
            'GET /api/v1/admin/reports?status=OPEN&limit=1': { body: { reports: [], openCount: 0 } },
        })
        renderApp('/overview')

        expect(await screen.findByText('Nothing needs attention')).toBeInTheDocument()
        expect(screen.getByTestId('overview-attention-count')).toHaveTextContent('All clear')
        expect(tile('open-reports')).toHaveTextContent('Open reports0None open')
        expect(tile('system-keys')).toHaveTextContent('3 of 3All set')
        expect(within(screen.getByTestId('overview-keys')).getByText('1 active key · any tier')).toBeInTheDocument()
        expect(within(screen.getByTestId('overview-keys')).getByText('1 active key · PAID')).toBeInTheDocument()
    })

    it('shows its reads in flight', async () => {
        mockApi({ ...adminRoutes(), [LLM_KEYS]: pending })
        renderApp('/overview')

        expect(await screen.findByText('Checking…')).toBeInTheDocument()
        expect(tile('system-keys')).toHaveTextContent('System keys…')
        expect(screen.queryByTestId('overview-attention-count')).not.toBeInTheDocument()
    })

    it('names a read that failed with its request id, and tries it again', async () => {
        let fail = true
        const fetchMock = mockApi({
            ...adminRoutes(),
            [LLM_KEYS]: () => (fail ? failure('req-keys-500') : allKeysSet),
        })
        const { user } = renderApp('/overview')

        const row = await screen.findByTestId('overview-attention-failed')
        expect(row).toHaveTextContent('System keys could not be checked')
        expect(row).toHaveTextContent('Request ID req-keys-500')
        expect(tile('system-keys')).toHaveTextContent('System keys—Could not load')
        expect(screen.getAllByTestId('toast').map((toast) => toast.textContent)).toContain(
            'Internal server error · Request ID req-keys-500'
        )

        fail = false
        await user.click(within(row).getByTestId('overview-retry'))
        await waitFor(() => expect(tile('system-keys')).toHaveTextContent('3 of 3'))
        const llmReads = callsTo(fetchMock, 'GET', '/api/v1/admin/system-api-keys').filter((call) => call.url.searchParams.get('kind') === 'LLM')
        expect(llmReads).toHaveLength(2)
    })

    it('shares its reads with the pages it links to', async () => {
        const fetchMock = mockApi(adminRoutes())
        const { user } = renderApp('/overview')
        await waitFor(() => expect(tile('open-reports')).toHaveTextContent('Open reports3'))

        await user.click(tile('open-reports'))
        await screen.findByTestId('reports-page')
        const openLists = callsTo(fetchMock, 'GET', '/api/v1/admin/reports').filter((call) => call.url.searchParams.get('limit') === '25')
        expect(openLists).toHaveLength(1)
    })

    it('stacks the tiles and cards on a phone', async () => {
        mockApi(adminRoutes())
        renderApp('/overview', { phone: true })

        await waitFor(() => expect(screen.getByTestId('mobile-header-title')).toHaveTextContent('Overview'))
        expect(await screen.findByTestId('overview-tiles')).toBeInTheDocument()
        expect(screen.getByTestId('overview-attention')).toBeInTheDocument()
        expect(screen.queryByTestId('overview-keys')).not.toBeInTheDocument()
    })
})
