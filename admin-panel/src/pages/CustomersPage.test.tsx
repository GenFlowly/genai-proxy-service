import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { dateTime, longDate } from '../lib/format'
import { adminRoutes, byokCustomer, freeCaps, freeCustomer, paidCustomer } from '../test/fixtures'
import { callsTo, failure, mockApi } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

const LOOKUP = '/api/v1/admin/customers/lookup'

async function searchFor(user: ReturnType<typeof renderApp>['user'], query: string) {
    const field = await screen.findByTestId('customer-search')
    await user.clear(field)
    await user.type(field, query)
    await user.click(screen.getByTestId('customer-search-submit'))
}

describe('the Customers page', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('starts with the FREE caps and a search box', async () => {
        mockApi(adminRoutes())
        renderApp('/customers')

        expect(await screen.findByRole('heading', { level: 1, name: 'Customers' })).toBeInTheDocument()
        expect(await screen.findByTestId('cap-day')).toHaveTextContent('FREE · per day$1.00then the customer is stopped until 00:00 UTC')
        expect(screen.getByTestId('cap-month')).toHaveTextContent('$10.00')
        expect(screen.getByTestId('cap-requests')).toHaveTextContent('200')
        expect(screen.getByTestId('paygo-saved')).toHaveTextContent(`Saved ${longDate('2026-12-15T10:00:00Z')} by CUADMIN`)
        expect(screen.getByTestId('customer-results')).toHaveTextContent('Find a customer by their exact email, username or customer id.')
        expect(screen.getByTestId('customer-search-submit')).toBeDisabled()
    })

    it('runs the search on Enter in the search box', async () => {
        const fetchMock = mockApi(adminRoutes())
        const { user } = renderApp('/customers')

        const field = await screen.findByTestId('customer-search')
        await user.type(field, `${freeCustomer.email}{Enter}`)

        expect(await screen.findByTestId(`customer-row-${freeCustomer.customerId}`)).toBeInTheDocument()
        expect(callsTo(fetchMock, 'GET', LOOKUP)).toHaveLength(1)
        expect(callsTo(fetchMock, 'GET', LOOKUP)[0].url.searchParams.get('q')).toBe(freeCustomer.email)
    })

    it('finds a customer by email with their class, tier and FREE usage against the caps', async () => {
        const fetchMock = mockApi(adminRoutes())
        const { user } = renderApp('/customers')

        await searchFor(user, freeCustomer.email)
        const row = await screen.findByTestId(`customer-row-${freeCustomer.customerId}`)
        expect(callsTo(fetchMock, 'GET', LOOKUP)[0].url.searchParams.get('q')).toBe(freeCustomer.email)
        expect(row).toHaveTextContent(freeCustomer.email)
        expect(row).toHaveTextContent(freeCustomer.customerId)
        expect(row).toHaveTextContent('PAYGO')
        expect(row).toHaveTextContent('FREE')
        expect(row).toHaveTextContent('$1.00 of $1.00 today')
        expect(row).toHaveTextContent('$6.42 of $10.00 this month · 214 requests')
        expect(within(row).getByTestId(`free-meter-${freeCustomer.customerId}`)).toHaveAttribute('aria-valuenow', '100')
        expect(screen.getByTestId('customer-result-count')).toHaveTextContent('1 customer')
    })

    it('shows the selected customer in the dock: details, cap state and spend by kind this month', async () => {
        const fetchMock = mockApi(adminRoutes())
        const { user } = renderApp('/customers')

        await searchFor(user, freeCustomer.email)
        const details = await screen.findByTestId('customer-details')
        expect(details).toHaveTextContent('@nkrt')
        expect(details).toHaveTextContent(freeCustomer.email)
        expect(details).toHaveTextContent(`Signed up${longDate(freeCustomer.createdAt)}`)
        expect(details).toHaveTextContent('Web and iOS app')
        const usage = screen.getByTestId('customer-usage-card')
        expect(usage).toHaveTextContent('At the cap')
        expect(within(usage).getByTestId('customer-usage-today')).toHaveTextContent('$1.00 of $1.00 · 214 of 200 requests')
        expect(within(usage).getByTestId('customer-usage-reached')).toHaveTextContent(`the daily dollar cap until ${dateTime(freeCustomer.usage.resetsAt)}`)
        expect(await within(usage).findByText('LLM $5.90 · embeddings $0.52')).toBeInTheDocument()
        expect(within(usage).getByTestId('customer-usage-by-kind')).toHaveTextContent('web search $0.31 (estimate) · vector DB 2,610 calls')

        const usageCall = callsTo(fetchMock, 'GET', '/api/v1/admin/customers/usage')[0]
        const today = new Date().toISOString().slice(0, 10)
        expect(usageCall.url.searchParams.get('customerId')).toBe(freeCustomer.customerId)
        expect(usageCall.url.searchParams.get('from')).toBe(`${today.slice(0, 8)}01`)
        expect(usageCall.url.searchParams.get('to')).toBe(today)
    })

    it('shows PAID without a cap and BYOK on their own keys', async () => {
        mockApi({ ...adminRoutes(), [`GET ${LOOKUP}`]: { body: { customers: [paidCustomer, byokCustomer] } } })
        const { user } = renderApp('/customers')

        await searchFor(user, 'mia')
        const paid = await screen.findByTestId(`customer-row-${paidCustomer.customerId}`)
        expect(paid).toHaveTextContent('PAID')
        expect(paid).toHaveTextContent('$3.18 today')
        expect(paid).toHaveTextContent('$41.90 this month · no cap')
        const byok = screen.getByTestId(`customer-row-${byokCustomer.customerId}`)
        expect(byok).toHaveTextContent('BYOK')
        expect(byok).toHaveTextContent('Own keys')
        expect(screen.getByTestId('customer-result-count')).toHaveTextContent('2 customers')

        await user.click(byok)
        await waitFor(() => expect(screen.getByTestId('customer-details')).toHaveTextContent(byokCustomer.email))
        expect(screen.getByTestId('customer-details')).toHaveTextContent('Web and iOS app, Admin panel')
        expect(screen.queryByTestId('customer-tier')).not.toBeInTheDocument()
    })

    it('says when nobody matches, and shows a failed search with its request id', async () => {
        let fail = false
        mockApi({ ...adminRoutes(), [`GET ${LOOKUP}`]: () => (fail ? failure('req-lookup') : { body: { customers: [] } }) })
        const { user } = renderApp('/customers')

        await searchFor(user, 'nobody@example.com')
        expect(await screen.findByTestId('customer-search-empty')).toHaveTextContent('No customer has the email, username or id “nobody@example.com”.')

        fail = true
        await searchFor(user, 'someone@example.com')
        expect(await screen.findByTestId('customer-search-error')).toHaveTextContent('Internal server error · Request ID req-lookup')
    })

    it('moves a customer to BYOK after BYOK is typed, saying their own keys are now required', async () => {
        const fetchMock = mockApi({
            ...adminRoutes(),
            'PATCH /api/v1/admin/customers': { body: { customerId: freeCustomer.customerId, accountClass: 'BYOK', tier: 'FREE', updatedRows: 1 } },
        })
        const { user } = renderApp('/customers')

        await searchFor(user, freeCustomer.email)
        const change = await screen.findByTestId('customer-change')
        expect(within(change).getByTestId('customer-change-save')).toBeDisabled()
        await user.selectOptions(within(change).getByTestId('customer-class'), 'BYOK')
        expect(within(change).getByTestId('byok-note')).toHaveTextContent('Their own keys are required from their next request')
        expect(within(change).queryByTestId('customer-tier')).not.toBeInTheDocument()
        await user.click(within(change).getByTestId('customer-change-save'))

        expect(await screen.findByRole('heading', { name: `Move ${freeCustomer.email} to BYOK?` })).toBeInTheDocument()
        await user.type(screen.getByTestId('confirm-dialog-input'), 'BYOK')
        await user.click(screen.getByTestId('confirm-dialog-confirm'))

        await waitFor(() => expect(callsTo(fetchMock, 'PATCH', '/api/v1/admin/customers')).toHaveLength(1))
        const patch = callsTo(fetchMock, 'PATCH', '/api/v1/admin/customers')[0]
        expect(patch.url.searchParams.get('customerId')).toBe(freeCustomer.customerId)
        expect(patch.body).toEqual({ accountClass: 'BYOK' })
        expect(await screen.findByText(`${freeCustomer.email} is now BYOK`)).toBeInTheDocument()
        await waitFor(() => expect(callsTo(fetchMock, 'GET', LOOKUP)).toHaveLength(2))
    })

    it('moves a PAYGO customer to PAID, sending only the tier', async () => {
        const fetchMock = mockApi({
            ...adminRoutes(),
            'PATCH /api/v1/admin/customers': { body: { customerId: freeCustomer.customerId, accountClass: 'PAYGO', tier: 'PAID', updatedRows: 1 } },
        })
        const { user } = renderApp('/customers')

        await searchFor(user, freeCustomer.email)
        const change = await screen.findByTestId('customer-change')
        await user.selectOptions(within(change).getByTestId('customer-tier'), 'PAID')
        await user.click(within(change).getByTestId('customer-change-save'))
        expect(await screen.findByTestId('confirm-dialog')).toHaveTextContent('they run on the platform’s PAID keys with no cap')
        await user.type(screen.getByTestId('confirm-dialog-input'), 'PAID')
        await user.click(screen.getByTestId('confirm-dialog-confirm'))

        await waitFor(() => expect(callsTo(fetchMock, 'PATCH', '/api/v1/admin/customers')).toHaveLength(1))
        expect(callsTo(fetchMock, 'PATCH', '/api/v1/admin/customers')[0].body).toEqual({ tier: 'PAID' })
        expect(await screen.findByText(`${freeCustomer.email} is now PAYGO PAID`)).toBeInTheDocument()
    })

    it('edits the FREE caps, refusing a value that is not a cap', async () => {
        const saved = { usdPerDay: 2, usdPerMonth: 10, requestsPerDay: 200 }
        const fetchMock = mockApi({
            ...adminRoutes(),
            'PUT /api/v1/admin/paygo-limits': { body: { enabled: true, free: saved, defaults: freeCaps, configured: true, updatedAt: '2026-12-16T10:00:00Z', updatedBy: 'CUADMIN' } },
        })
        const { user } = renderApp('/customers')

        await user.click(await screen.findByTestId('edit-caps'))
        const form = screen.getByTestId('caps-form')
        expect(within(form).getByTestId('caps-save')).toBeDisabled()
        await user.clear(within(form).getByTestId('cap-requests-day'))
        await user.type(within(form).getByTestId('cap-requests-day'), '1.5')
        expect(within(form).getByTestId('caps-save')).toBeDisabled()
        await user.clear(within(form).getByTestId('cap-requests-day'))
        await user.type(within(form).getByTestId('cap-requests-day'), '200')
        await user.clear(within(form).getByTestId('cap-usd-day'))
        await user.type(within(form).getByTestId('cap-usd-day'), '2')
        await user.click(within(form).getByTestId('caps-save'))

        await waitFor(() => expect(callsTo(fetchMock, 'PUT', '/api/v1/admin/paygo-limits')).toHaveLength(1))
        expect(callsTo(fetchMock, 'PUT', '/api/v1/admin/paygo-limits')[0].body).toEqual({ free: saved })
        expect(await screen.findByText('FREE caps saved: $2.00 a day, $10.00 a month and 200 requests a day')).toBeInTheDocument()
        expect(screen.getByTestId('cap-day')).toHaveTextContent('$2.00')
    })

    it('keeps the last search when the admin comes back to the page', async () => {
        const fetchMock = mockApi(adminRoutes())
        const { user } = renderApp('/customers')

        await searchFor(user, freeCustomer.email)
        await screen.findByTestId(`customer-row-${freeCustomer.customerId}`)
        await user.click(screen.getByTestId('nav-row-overview'))
        await screen.findByRole('heading', { level: 1, name: 'Overview' })
        await user.click(screen.getByTestId('nav-row-customers'))

        expect(await screen.findByTestId(`customer-row-${freeCustomer.customerId}`)).toBeInTheDocument()
        expect(screen.getByTestId('customer-search')).toHaveValue(freeCustomer.email)
        expect(callsTo(fetchMock, 'GET', LOOKUP)).toHaveLength(1)
    })

    it('says PAYGO is off in place of the tiers card, with no cap and no class or tier change', async () => {
        const fetchMock = mockApi({
            ...adminRoutes(),
            'GET /api/v1/admin/paygo-limits': { body: { enabled: false, free: freeCaps, defaults: freeCaps, configured: false } },
        })
        const { user } = renderApp('/customers')

        expect(await screen.findByText('PAYGO is off')).toBeInTheDocument()
        expect(screen.getAllByText(/every customer uses their own keys with no limits/i)).toHaveLength(1)
        expect(screen.queryByTestId('paygo-tiers')).not.toBeInTheDocument()
        expect(screen.queryByTestId('edit-caps')).not.toBeInTheDocument()

        await searchFor(user, freeCustomer.email)
        const row = await screen.findByTestId(`customer-row-${freeCustomer.customerId}`)
        expect(row).toHaveTextContent('PAYGO')
        expect(row).toHaveTextContent('Own keys')
        expect(within(row).queryByTestId(`free-meter-${freeCustomer.customerId}`)).not.toBeInTheDocument()
        const usage = await screen.findByTestId('customer-usage-card')
        expect(usage).not.toHaveTextContent('At the cap')
        expect(within(usage).queryByTestId('customer-usage-today')).not.toBeInTheDocument()
        expect(screen.queryByTestId('customer-change')).not.toBeInTheDocument()
        expect(callsTo(fetchMock, 'PATCH', '/api/v1/admin/customers')).toHaveLength(0)
    })

    it('stacks the customers on a phone with the selected one’s cards below', async () => {
        mockApi(adminRoutes())
        const { user } = renderApp('/customers', { phone: true })

        await searchFor(user, freeCustomer.email)
        const row = await screen.findByTestId(`customer-row-${freeCustomer.customerId}`)
        expect(row).toHaveTextContent('$1.00 of $1.00 today · at the cap')
        const cards = screen.getByTestId('customer-phone-dock')
        expect(within(cards).getByTestId('customer-change')).toBeInTheDocument()
    })
})
