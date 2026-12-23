import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { adminRoutes, openReport } from '../test/fixtures'
import { callsTo, failure, mockApi, MockRoute, pending } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

const spamReport = {
    ...openReport,
    entityId: 'INSGROWTH',
    entityType: 'INSTRUCTION',
    title: 'Growth hacks that 10x anything',
    ownerUsername: 'promo_pete',
    reporterCustomerId: 'CUALEX',
    reporterUsername: 'alex.r',
    reason: 'SPAM',
    details: 'Ads in every reply.',
    createdAt: '2026-12-12T09:00:00Z',
}

const partReport = {
    ...openReport,
    entityId: 'PRT-0b5e3f2a-6c1d-4e8f-9a7b-1c2d3e4f5a6b',
    entityType: 'PART',
    title: 'Citations',
    contentSnapshot: 'Cite every source.',
    reporterCustomerId: 'CUSAM',
    createdAt: '2026-12-13T09:00:00Z',
}

const resolvedReport = {
    ...openReport,
    status: 'RESOLVED',
    resolution: 'MADE_PRIVATE',
    resolutionNote: 'Shares removed.',
}

const reportPath = `/api/v1/admin/reports/${openReport.entityId}/${openReport.reporterCustomerId}`

function routes(overrides: Record<string, MockRoute> = {}): Record<string, MockRoute> {
    return {
        ...adminRoutes(),
        'GET /api/v1/admin/reports': ({ url }: { url: URL }) => (url.searchParams.get('status') === 'RESOLVED'
            ? { body: { reports: [resolvedReport], openCount: 2 } }
            : { body: { reports: [openReport, spamReport], openCount: 2 } }),
        ...overrides,
    }
}

describe('the Reports page', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('lists the open reports with the open count, and shows the selected one', async () => {
        mockApi(routes())
        const { user } = renderApp('/reports')

        const page = await screen.findByTestId('reports-page')
        expect(within(page).getByRole('heading', { level: 1, name: 'Reports' })).toBeInTheDocument()
        expect(await screen.findByTestId('reports-tab-open')).toHaveTextContent('Open · 2')
        expect(await screen.findByTestId(`report-row-${openReport.entityId}`)).toHaveAttribute('aria-selected', 'true')
        const detail = screen.getByTestId('report-detail')
        expect(detail).toHaveTextContent('Harassment or bullying')
        expect(within(detail).getByTestId('report-snapshot')).toHaveTextContent('User: plan 3 days in Lisbon')

        await user.click(screen.getByTestId('report-row-INSGROWTH'))
        expect(screen.getByTestId('report-detail')).toHaveTextContent('Growth hacks that 10x anything')
        expect(screen.getByTestId('report-note')).toHaveTextContent('Ads in every reply.')
    })

    it('shows a reported part by its name, labelled Part, and asks before making it private', async () => {
        mockApi(routes({ 'GET /api/v1/admin/reports': { body: { reports: [partReport], openCount: 1 } } }))
        const { user } = renderApp('/reports')

        const row = await screen.findByTestId(`report-row-${partReport.entityId}`)
        expect(row).toHaveTextContent('Part')
        expect(row).toHaveTextContent('Citations')
        expect(within(row).queryByRole('link')).not.toBeInTheDocument()
        const detail = screen.getByTestId('report-detail')
        expect(detail).toHaveTextContent('Citations')
        expect(within(detail).getByTestId('report-snapshot')).toHaveTextContent('Cite every source.')

        await user.click(screen.getByTestId('report-make-private'))
        expect(await screen.findByText(/Every share of the part is removed/)).toBeInTheDocument()
    })

    it('resolves a report only after RESOLVE is typed, then says so', async () => {
        const fetchMock = mockApi(routes({ [`POST ${reportPath}`]: { body: { status: 'success' } } }))
        const { user } = renderApp('/reports')

        await user.type(await screen.findByTestId('report-resolution-note'), 'Talked to the owner')
        await user.click(screen.getByTestId('report-resolve'))
        expect(await screen.findByRole('heading', { name: 'Resolve this report?' })).toBeInTheDocument()
        await user.click(screen.getByTestId('confirm-dialog-cancel'))
        expect(callsTo(fetchMock, 'POST', reportPath)).toHaveLength(0)

        await user.click(screen.getByTestId('report-resolve'))
        await user.type(await screen.findByTestId('confirm-dialog-input'), 'RESOLVE')
        await user.click(screen.getByTestId('confirm-dialog-confirm'))
        await waitFor(() => expect(callsTo(fetchMock, 'POST', reportPath)).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', reportPath)[0].body).toEqual({ action: 'RESOLVE', note: 'Talked to the owner' })
        expect(await screen.findByText('Report resolved')).toBeInTheDocument()
    })

    it.each([
        ['report-dismiss', 'Dismiss this report?', 'DISMISS', 'DISMISS', 'Report dismissed'],
        ['report-make-private', 'Make “Trip planning for Lisbon” private?', 'PRIVATE', 'MAKE_PRIVATE', 'Item made private'],
    ])('runs %s through the typed confirm', async (button, title, word, action, toast) => {
        const fetchMock = mockApi(routes({ [`POST ${reportPath}`]: { body: { status: 'success' } } }))
        const { user } = renderApp('/reports')

        await user.click(await screen.findByTestId(button))
        expect(await screen.findByRole('heading', { name: title })).toBeInTheDocument()
        await user.type(screen.getByTestId('confirm-dialog-input'), word)
        await user.click(screen.getByTestId('confirm-dialog-confirm'))
        await waitFor(() => expect(callsTo(fetchMock, 'POST', reportPath)[0]?.body).toEqual({ action }))
        expect(await screen.findByText(toast)).toBeInTheDocument()
    })

    it('shows a failed action with its request id', async () => {
        mockApi(routes({ [`POST ${reportPath}`]: failure('req-resolve-409', 409, 'REPORT_ALREADY_RESOLVED') }))
        const { user } = renderApp('/reports')

        await user.click(await screen.findByTestId('report-dismiss'))
        await user.type(await screen.findByTestId('confirm-dialog-input'), 'DISMISS')
        await user.click(screen.getByTestId('confirm-dialog-confirm'))
        expect(await screen.findByText('This report has already been resolved. · Request ID req-resolve-409')).toBeInTheDocument()
    })

    it('switches to the resolved reports, which have no actions', async () => {
        mockApi(routes())
        const { user } = renderApp('/reports')

        await user.click(await screen.findByTestId('reports-tab-resolved'))
        const detail = await screen.findByTestId('report-detail')
        await waitFor(() => expect(detail).toHaveTextContent('Made private'))
        expect(detail).toHaveTextContent('Shares removed.')
        expect(screen.queryByTestId('report-resolve')).not.toBeInTheDocument()
    })

    it('says so when nothing is open', async () => {
        mockApi({ ...adminRoutes(), 'GET /api/v1/admin/reports': { body: { reports: [], openCount: 0 } } })
        renderApp('/reports')

        expect(await screen.findByTestId('state-empty')).toHaveTextContent('No open reports')
        expect(screen.getByTestId('reports-tab-open')).toHaveTextContent('Open · 0')
    })

    it('shows the list in flight, and a failed list with its request id and Try again', async () => {
        mockApi({ ...adminRoutes(), 'GET /api/v1/admin/reports': pending })
        const loading = renderApp('/reports')
        expect(await screen.findByTestId('state-loading')).toHaveTextContent('Loading reports…')
        loading.unmount()

        let fail = true
        mockApi({ ...routes(), 'GET /api/v1/admin/reports': () => (fail ? failure('req-reports-500') : { body: { reports: [openReport], openCount: 1 } }) })
        const { user } = renderApp('/reports')
        const error = await screen.findByTestId('state-error')
        expect(error).toHaveTextContent('The reports could not be loaded')
        expect(error).toHaveTextContent('Internal server error · Request ID req-reports-500')
        fail = false
        await user.click(within(error).getByTestId('state-retry'))
        expect(await screen.findByTestId('report-detail')).toBeInTheDocument()
    })

    it('loads the next page on demand', async () => {
        const fetchMock = mockApi({
            ...adminRoutes(),
            'GET /api/v1/admin/reports': ({ url }) => (url.searchParams.get('cursor')
                ? { body: { reports: [spamReport], openCount: 2 } }
                : { body: { reports: [openReport], openCount: 2, nextCursor: 'page-2' } }),
        })
        const { user } = renderApp('/reports')

        await user.click(await screen.findByTestId('reports-load-more'))
        expect(await screen.findByTestId('report-row-INSGROWTH')).toBeInTheDocument()
        const pages = callsTo(fetchMock, 'GET', '/api/v1/admin/reports').filter((call) => call.url.searchParams.get('limit') === '25')
        expect(pages.map((call) => call.url.searchParams.get('cursor'))).toEqual([null, 'page-2'])
    })

    it('lists reports as rows above the selected report on a phone', async () => {
        mockApi(routes())
        const { user } = renderApp('/reports', { phone: true })

        await waitFor(() => expect(screen.getByTestId('mobile-header-subtitle')).toHaveTextContent('2 open'))
        const row = await screen.findByTestId('report-row-INSGROWTH')
        expect(row).toHaveTextContent('Instruction · Growth hacks that 10x anything · @promo_pete')
        await user.click(row)
        expect(screen.getByTestId('report-detail')).toHaveTextContent('Spam')
        expect(screen.getByTestId('report-resolve')).toBeInTheDocument()
    })
})
