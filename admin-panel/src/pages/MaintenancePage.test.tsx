import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { adminRoutes } from '../test/fixtures'
import { callsTo, failure, mockApi, MockResponse } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

const REFRESH = '/api/v1/admin/model-catalog/refresh'

describe('the Maintenance page', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('has no result before the first refresh', async () => {
        mockApi(adminRoutes())
        renderApp('/maintenance')

        expect(await screen.findByRole('heading', { level: 1, name: 'Maintenance' })).toBeInTheDocument()
        expect(screen.getByTestId('maintenance-last-result')).toHaveTextContent('No refresh from this panel yet in this session.')
    })

    it('refreshes the model catalog and keeps the result while the admin moves between pages', async () => {
        let answer!: (response: MockResponse) => void
        const fetchMock = mockApi({
            ...adminRoutes(),
            [`POST ${REFRESH}`]: () => new Promise<MockResponse>((resolve) => { answer = resolve }),
        })
        const { user } = renderApp('/maintenance')

        await user.click(await screen.findByTestId('maintenance-refresh'))
        expect(screen.getByTestId('maintenance-refresh')).toHaveTextContent('Refreshing…')
        expect(screen.getByTestId('maintenance-refresh')).toBeDisabled()
        answer({ body: { modelsStored: { OPENAI: '42', CLAUDE: '11' } } })

        expect(await screen.findByText('Model catalog refreshed')).toBeInTheDocument()
        expect(screen.getByTestId('maintenance-last-result')).toHaveTextContent('53 models from 2 vendors · OpenAI 42 · Anthropic 11')
        expect(screen.getByTestId('maintenance-catalog')).toHaveTextContent('Refreshed at')
        expect(callsTo(fetchMock, 'POST', REFRESH)).toHaveLength(1)

        await user.click(screen.getByTestId('nav-row-reports'))
        await screen.findByTestId('reports-page')
        await user.click(screen.getByTestId('nav-row-maintenance'))
        expect(await screen.findByTestId('maintenance-last-result')).toHaveTextContent('53 models from 2 vendors')
    })

    it('shows a failed refresh with its request id', async () => {
        mockApi({ ...adminRoutes(), [`POST ${REFRESH}`]: failure('req-catalog-500') })
        const { user } = renderApp('/maintenance')

        await user.click(await screen.findByTestId('maintenance-refresh'))
        await waitFor(() => expect(screen.getByTestId('maintenance-last-result')).toHaveTextContent('Internal server error · Request ID req-catalog-500'))
        expect(screen.getByTestId('maintenance-catalog')).toHaveTextContent('Refresh failed')
        expect(screen.getAllByTestId('toast').map((toast) => toast.textContent)).toContain('Internal server error · Request ID req-catalog-500')
    })

    it('is one card on a phone', async () => {
        mockApi(adminRoutes())
        renderApp('/maintenance', { phone: true })

        await waitFor(() => expect(screen.getByTestId('mobile-header-title')).toHaveTextContent('Maintenance'))
        expect(screen.getByTestId('mobile-header-subtitle')).toHaveTextContent('Model catalog')
        expect(await screen.findByTestId('maintenance-refresh')).toBeInTheDocument()
    })
})
