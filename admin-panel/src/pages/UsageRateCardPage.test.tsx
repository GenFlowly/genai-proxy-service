import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { adminRoutes } from '../test/fixtures'
import { callsTo, failure, mockApi, pending } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

const BASIC = 'web_search#basic'
const ADVANCED = 'web_search#advanced'

describe('the Usage rate card page', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('shows each rate of the category in its field, a rate never saved as zero', async () => {
        mockApi(adminRoutes())
        renderApp('/usage-rate-card')

        expect(await screen.findByRole('heading', { level: 1, name: 'Usage rate card' })).toBeInTheDocument()
        expect(await screen.findByTestId(`usage-rate-${BASIC}`)).toHaveValue('0.0080')
        expect(screen.getByTestId(`usage-rate-${ADVANCED}`)).toHaveValue('0.0000')
        const basic = screen.getByTestId(`usage-rate-row-${BASIC}`)
        expect(basic).toHaveTextContent('Basic search')
        expect(basic).toHaveTextContent('Rate key basic · one credit per call')
        expect(within(basic).getByTestId(`usage-rate-save-${BASIC}`)).toBeDisabled()
    })

    it('saves an edited rate inline and says so', async () => {
        const fetchMock = mockApi({ ...adminRoutes(), 'PUT /api/v1/admin/usage-rate-card': { body: { status: 'success' } } })
        const { user } = renderApp('/usage-rate-card')

        const field = await screen.findByTestId(`usage-rate-${ADVANCED}`)
        await user.clear(field)
        await user.type(field, '0.016')
        await user.click(screen.getByTestId(`usage-rate-save-${ADVANCED}`))

        await waitFor(() => expect(callsTo(fetchMock, 'PUT', '/api/v1/admin/usage-rate-card')).toHaveLength(1))
        expect(callsTo(fetchMock, 'PUT', '/api/v1/admin/usage-rate-card')[0].body).toEqual({
            category: 'web_search',
            rateKey: 'advanced',
            usdRate: 0.016,
        })
        expect(await screen.findByText('Advanced search saved at $0.0160 per credit')).toBeInTheDocument()
    })

    it('keeps Save off for a rate that is not a number', async () => {
        mockApi(adminRoutes())
        const { user } = renderApp('/usage-rate-card')

        const field = await screen.findByTestId(`usage-rate-${BASIC}`)
        await user.clear(field)
        await user.type(field, '-1')
        expect(screen.getByTestId(`usage-rate-save-${BASIC}`)).toBeDisabled()
        await user.clear(field)
        await user.type(field, 'abc')
        expect(screen.getByTestId(`usage-rate-save-${BASIC}`)).toBeDisabled()
    })

    it('shows the rate card in flight and a failed read with its request id', async () => {
        mockApi({ ...adminRoutes(), 'GET /api/v1/admin/usage-rate-card': pending })
        const loading = renderApp('/usage-rate-card')
        expect(await screen.findByTestId('state-loading')).toHaveTextContent('Loading the rate card…')
        loading.unmount()

        clearEtagCache()
        mockApi({ ...adminRoutes(), 'GET /api/v1/admin/usage-rate-card': failure('req-rates-500') })
        renderApp('/usage-rate-card')
        expect(await screen.findByTestId('state-error')).toHaveTextContent('Internal server error · Request ID req-rates-500')
    })

    it('sends model pricing questions to Maintenance', async () => {
        mockApi(adminRoutes())
        const { user } = renderApp('/usage-rate-card')

        await user.click(await screen.findByTestId('open-maintenance'))
        expect(await screen.findByRole('heading', { level: 1, name: 'Maintenance' })).toBeInTheDocument()
    })

    it('stacks the field and Save under each rate on a phone', async () => {
        mockApi(adminRoutes())
        renderApp('/usage-rate-card', { phone: true })

        const row = await screen.findByTestId(`usage-rate-row-${BASIC}`)
        expect(row).toHaveTextContent('One credit per call')
        expect(within(row).getByTestId(`usage-rate-${BASIC}`)).toBeInTheDocument()
        expect(screen.queryByTestId('open-maintenance')).not.toBeInTheDocument()
    })
})
