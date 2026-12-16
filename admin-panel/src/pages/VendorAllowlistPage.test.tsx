import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { dateTime, longDate } from '../lib/format'
import { adminRoutes, vendorAllowlist } from '../test/fixtures'
import { callsTo, failure, mockApi, MockRoute, pending } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

const ALLOWLIST = '/api/v1/admin/vendor-allowlist'
const MODELS = '/api/v1/admin/vendor-allowlist/models'
const REFRESH = '/api/v1/admin/model-catalog/refresh'

/** The panel's backend, with PUT answering the list it was sent the way the proxy does. */
function routes(extra: Record<string, MockRoute> = {}): Record<string, MockRoute> {
    return {
        ...adminRoutes(),
        [`PUT ${ALLOWLIST}`]: ({ body }) => {
            const sent = (body as { allowedVendors: { id: string; models: string[] }[] }).allowedVendors
            return {
                body: {
                    configured: sent.length > 0,
                    updatedAt: '2026-12-16T09:00:00Z',
                    updatedBy: 'CUADMIN',
                    vendors: vendorAllowlist.vendors.map((vendor) => {
                        const entry = sent.find((allowed) => allowed.id === vendor.id)
                        return { ...vendor, allowed: sent.length === 0 || entry != null, models: entry?.models ?? [] }
                    }),
                },
            }
        },
        ...extra,
    }
}

function row(model: string) {
    return screen.getByTestId(`model-row-${model}`)
}

function modelSwitch(model: string) {
    return within(row(model)).getByRole('switch')
}

describe('the Vendor allowlist page', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('lists vendors as Visible and Hidden with their model counts, and the first visible vendor’s models', async () => {
        const fetchMock = mockApi(routes())
        renderApp('/vendor-allowlist')

        expect(await screen.findByRole('heading', { level: 1, name: 'Vendor allowlist' })).toBeInTheDocument()
        expect(await screen.findByTestId('allowlist-vendors')).toHaveTextContent('2 of 3 vendors')
        expect(screen.getByTestId('allowlist-models')).toHaveTextContent('3 of 5 models')
        expect(screen.getByTestId('allowlist-saved')).toHaveTextContent(`Saved ${longDate('2026-12-09T10:00:00Z')} by CUADMIN`)
        expect(screen.getByTestId('vendor-group-visible')).toHaveTextContent('Visible · 2')
        expect(screen.getByTestId('vendor-group-hidden')).toHaveTextContent('Hidden · 1')
        expect(screen.getByTestId('vendor-pill-openai')).toHaveTextContent('2 of 4')
        expect(screen.getByTestId('vendor-pill-groq')).toHaveTextContent('All models')
        expect(screen.getByTestId('vendor-pill-anthropic')).toHaveTextContent('off')
        expect(within(screen.getByTestId('vendor-row-anthropic')).getByRole('switch')).not.toBeChecked()
        expect(screen.getByTestId('vendor-pick-openai')).toHaveAttribute('aria-current', 'true')

        const card = screen.getByTestId('models-card')
        expect(card).toHaveTextContent('OpenAI')
        expect(within(card).getByTestId('models-count')).toHaveTextContent('2 of 4 allowed')
        await screen.findByTestId('model-row-gpt-5.4')
        expect(callsTo(fetchMock, 'GET', MODELS)[0].url.searchParams.get('vendor')).toBe('openai')
        expect(row('gpt-5.4')).toHaveTextContent('gpt-5.4ToolsVisionPDF1.1M$2.50$15.00')
        expect(row('gpt-4o-2024-08-06')).toHaveTextContent('snapshot')
        expect(modelSwitch('gpt-5.4')).toBeChecked()
        expect(modelSwitch('gpt-4')).not.toBeChecked()
        expect(screen.getByTestId('rates-note')).toHaveTextContent(`Rates as of ${dateTime('2026-12-15T06:00:00Z')} from the model catalog.`)

        const link = screen.getByTestId('rate-card-link')
        expect(link).toHaveTextContent('OpenAI rate card')
        expect(link).toHaveAttribute('href', 'https://openai.com/api/pricing/')
        expect(link).toHaveAttribute('target', '_blank')
        expect(link).toHaveAttribute('rel', 'noopener noreferrer')

        expect(screen.getByTestId('save-bar-title')).toHaveTextContent('No unsaved changes')
        expect(screen.getByTestId('allowlist-save')).toBeDisabled()
    })

    it('collects model and vendor changes in the save bar, and Discard drops them', async () => {
        mockApi(routes())
        const { user } = renderApp('/vendor-allowlist')
        await screen.findByTestId('model-row-gpt-4')

        await user.click(modelSwitch('gpt-4'))
        expect(modelSwitch('gpt-4')).toBeChecked()
        expect(screen.getByTestId('vendor-pill-openai')).toHaveTextContent('3 of 4')
        await user.click(within(screen.getByTestId('vendor-row-groq')).getByRole('switch'))
        expect(screen.getByTestId('vendor-pill-groq')).toHaveTextContent('off')
        expect(screen.getByTestId('vendor-group-visible')).toHaveTextContent('Visible · 2')

        expect(screen.getByTestId('save-bar-title')).toHaveTextContent('2 unsaved changes')
        expect(screen.getByTestId('save-bar-detail')).toHaveTextContent('OpenAI: 3 of 4 models · Groq hidden')

        await user.click(screen.getByTestId('allowlist-discard'))
        expect(screen.getByTestId('save-bar-title')).toHaveTextContent('No unsaved changes')
        expect(modelSwitch('gpt-4')).not.toBeChecked()
        expect(screen.getByTestId('vendor-pill-groq')).toHaveTextContent('All models')
    })

    it('saves the vendors switched on with their model lists', async () => {
        const fetchMock = mockApi(routes())
        const { user } = renderApp('/vendor-allowlist')
        await screen.findByTestId('model-row-gpt-4')

        await user.click(modelSwitch('gpt-4'))
        await user.click(within(screen.getByTestId('vendor-row-anthropic')).getByRole('switch'))
        await user.click(screen.getByTestId('allowlist-save'))

        expect(await screen.findByText('Saved. Customers see 3 vendors.')).toBeInTheDocument()
        expect(callsTo(fetchMock, 'PUT', ALLOWLIST)[0].body).toEqual({
            allowedVendors: [
                { id: 'openai', models: ['gpt-5.4', 'gpt-5.4-mini', 'gpt-4'] },
                { id: 'anthropic', models: [] },
                { id: 'groq', models: [] },
            ],
        })
        expect(screen.getByTestId('save-bar-title')).toHaveTextContent('No unsaved changes')
        expect(screen.getByTestId('allowlist-vendors')).toHaveTextContent('3 of 3 vendors')
        expect(screen.getByTestId('allowlist-saved')).toHaveTextContent(`Saved ${longDate('2026-12-16T09:00:00Z')} by CUADMIN`)
        expect(screen.queryByTestId('vendor-group-hidden')).not.toBeInTheDocument()
    })

    it('filters by name, shows only the allowed models, hides snapshots, selects the shown ones and clears', async () => {
        mockApi(routes())
        const { user } = renderApp('/vendor-allowlist')
        await screen.findByTestId('model-row-gpt-4')

        await user.click(screen.getByTestId('models-only-selected'))
        expect(screen.getByTestId('models-only-selected')).toHaveAttribute('aria-pressed', 'true')
        expect(screen.queryByTestId('model-row-gpt-4')).not.toBeInTheDocument()
        expect(screen.getByTestId('model-row-gpt-5.4-mini')).toBeInTheDocument()
        await user.click(screen.getByTestId('models-all'))

        await user.click(screen.getByTestId('hide-snapshots'))
        expect(screen.queryByTestId('model-row-gpt-4o-2024-08-06')).not.toBeInTheDocument()
        await user.click(screen.getByTestId('models-select-all'))
        expect(screen.getByTestId('vendor-pill-openai')).toHaveTextContent('3 of 4')
        expect(modelSwitch('gpt-4')).toBeChecked()
        await user.click(screen.getByTestId('hide-snapshots'))
        expect(modelSwitch('gpt-4o-2024-08-06')).not.toBeChecked()

        await user.type(screen.getByTestId('model-filter').querySelector('input') ?? screen.getByTestId('model-filter'), 'mini')
        expect(screen.queryByTestId('model-row-gpt-4')).not.toBeInTheDocument()
        expect(screen.getByTestId('model-row-gpt-5.4-mini')).toBeInTheDocument()

        await user.click(screen.getByTestId('models-clear'))
        expect(screen.getByTestId('vendor-pill-openai')).toHaveTextContent('All models')
        expect(screen.getByTestId('models-count')).toHaveTextContent('All models')
        expect(screen.getByTestId('save-bar-detail')).toHaveTextContent('OpenAI: all models')
    })

    it('hides one model of a vendor showing every model by picking the others, and keeps the last one', async () => {
        mockApi(routes())
        const { user } = renderApp('/vendor-allowlist')
        await user.click(await screen.findByTestId('vendor-pick-groq'))
        await screen.findByTestId('model-row-llama-4')
        expect(row('llama-4')).toHaveTextContent('llama-4ToolsVisionPDF131k——')
        expect(modelSwitch('llama-4')).toBeChecked()
        expect(modelSwitch('llama-4')).toBeDisabled()
        expect(screen.queryByTestId('rate-card-link')).not.toBeInTheDocument()

        await user.click(within(screen.getByTestId('vendor-row-anthropic')).getByRole('switch'))
        await user.click(screen.getByTestId('vendor-pick-anthropic'))
        await screen.findByTestId('model-row-claude-haiku-5-5')
        await user.click(modelSwitch('claude-haiku-5-5'))
        expect(screen.getByTestId('vendor-pill-anthropic')).toHaveTextContent('1 of 2')
        expect(modelSwitch('claude-opus-5-5')).toBeChecked()
        expect(modelSwitch('claude-opus-5-5')).toBeDisabled()
        expect(screen.getByTestId('save-bar-detail')).toHaveTextContent('Anthropic on, 1 of 2 models')
    })

    it('says a hidden vendor shows no models and keeps its switches off', async () => {
        mockApi(routes())
        const { user } = renderApp('/vendor-allowlist')
        await user.click(await screen.findByTestId('vendor-pick-anthropic'))

        expect(await screen.findByTestId('vendor-hidden-note')).toHaveTextContent('Anthropic is hidden: customers see none of its models.')
        await screen.findByTestId('model-row-claude-opus-5-5')
        expect(modelSwitch('claude-opus-5-5')).toBeDisabled()
        expect(screen.getByTestId('models-select-all')).toBeDisabled()
    })

    it('warns that switching every vendor off saves as every vendor visible', async () => {
        const fetchMock = mockApi(routes())
        const { user } = renderApp('/vendor-allowlist')
        await screen.findByTestId('model-row-gpt-4')

        await user.click(within(screen.getByTestId('vendor-row-openai')).getByRole('switch'))
        await user.click(within(screen.getByTestId('vendor-row-groq')).getByRole('switch'))
        expect(screen.getByTestId('save-bar-detail')).toHaveTextContent('No vendor switched on: saving keeps every vendor visible.')

        await user.click(screen.getByTestId('allowlist-save'))
        expect(await screen.findByText('Saved. No vendor is switched on, so every vendor stays visible to customers.')).toBeInTheDocument()
        expect(callsTo(fetchMock, 'PUT', ALLOWLIST)[0].body).toEqual({ allowedVendors: [] })
    })

    it('refreshes one vendor’s rates and reads its models again', async () => {
        const fetchMock = mockApi(routes({
            [`POST ${REFRESH}`]: { body: { modelsStored: { OPENAI: '4' }, vendors: [{ vendor: 'openai', modelsStored: 4, refreshedAt: '2026-12-16T09:00:00Z' }] } },
        }))
        const { user } = renderApp('/vendor-allowlist')
        await screen.findByTestId('model-row-gpt-4')

        await user.click(screen.getByTestId('refresh-rates'))

        expect(await screen.findByText('OpenAI rates refreshed · 4 models')).toBeInTheDocument()
        expect(callsTo(fetchMock, 'POST', REFRESH)[0].url.searchParams.get('vendor')).toBe('openai')
        await waitFor(() => expect(callsTo(fetchMock, 'GET', MODELS)).toHaveLength(2))
    })

    it('keeps the changes when a save is refused, with the server’s reason', async () => {
        mockApi(routes({
            [`PUT ${ALLOWLIST}`]: {
                status: 400,
                body: { error: 'x', code: 'ADMIN_VENDOR_MODELS_UNKNOWN', params: { vendor: 'openai', models: 'gpt-4' } },
                headers: { 'X-Request-Id': 'req-allow-400' },
            },
        }))
        const { user } = renderApp('/vendor-allowlist')
        await screen.findByTestId('model-row-gpt-4')

        await user.click(modelSwitch('gpt-4'))
        await user.click(screen.getByTestId('allowlist-save'))

        expect(await screen.findByText(/openai doesn’t list these models: gpt-4/)).toBeInTheDocument()
        expect(screen.getByTestId('save-bar-title')).toHaveTextContent('1 unsaved change')
        expect(modelSwitch('gpt-4')).toBeChecked()
    })

    it('reads an allowlist never saved as every vendor visible', async () => {
        mockApi(routes({
            [`GET ${ALLOWLIST}`]: {
                body: { configured: false, vendors: vendorAllowlist.vendors.map((vendor) => ({ ...vendor, allowed: true, models: [] })) },
            },
        }))
        renderApp('/vendor-allowlist')

        expect(await screen.findByTestId('allowlist-vendors')).toHaveTextContent('3 of 3 vendors')
        expect(screen.getByTestId('allowlist-saved')).toHaveTextContent('Never saved: every vendor is visible')
        expect(screen.getByTestId('save-bar-detail')).toHaveTextContent('Never saved: every vendor is visible')
        expect(screen.queryByTestId('vendor-group-hidden')).not.toBeInTheDocument()
    })

    it('shows the list in flight, a failed read, and a failed models read with Try again', async () => {
        mockApi(routes({ [`GET ${ALLOWLIST}`]: pending }))
        const loading = renderApp('/vendor-allowlist')
        expect(await screen.findByTestId('state-loading')).toHaveTextContent('Loading the vendor allowlist…')
        loading.unmount()

        clearEtagCache()
        mockApi(routes({ [`GET ${ALLOWLIST}`]: failure('req-allow-500') }))
        const failed = renderApp('/vendor-allowlist')
        expect(await screen.findByTestId('state-error')).toHaveTextContent('Internal server error · Request ID req-allow-500')
        failed.unmount()

        clearEtagCache()
        let modelReads = 0
        mockApi(routes({ [`GET ${MODELS}`]: () => (++modelReads === 1 ? failure('req-models-500') : { body: { vendor: 'openai', models: [], ratesAsOf: null } }) }))
        const { user } = renderApp('/vendor-allowlist')
        expect(await screen.findByTestId('models-error')).toHaveTextContent('OpenAI’s models could not be loaded. Internal server error · Request ID req-models-500')
        await user.click(screen.getByTestId('models-retry'))
        expect(await screen.findByText('The catalog lists no chat models for this vendor.')).toBeInTheDocument()
        expect(screen.getByTestId('rates-note')).toHaveTextContent('The model catalog holds no rates for this vendor yet')
    })

    it('on a phone, shows the vendor list and a vendor’s models as two screens', async () => {
        mockApi(routes())
        const { user } = renderApp('/vendor-allowlist', { phone: true })

        const visible = await screen.findByTestId('vendor-group-visible')
        expect(visible).toHaveTextContent('Visible2 vendors3 models')
        expect(screen.getByTestId('vendor-group-hidden')).toHaveTextContent('Hidden1 vendor')
        expect(screen.queryByTestId('models-card')).not.toBeInTheDocument()

        await user.click(screen.getByTestId('vendor-pick-openai'))
        await screen.findByTestId('model-row-gpt-5.4')
        expect(screen.getByTestId('mobile-header-title')).toHaveTextContent('OpenAI')
        expect(row('gpt-5.4')).toHaveTextContent('gpt-5.4Tools · Vision · PDF · 1.1M · $2.50 / $15 per M')
        expect(screen.getByTestId('rate-card-link')).toHaveAttribute('rel', 'noopener noreferrer')

        await user.click(modelSwitch('gpt-4'))
        expect(screen.getByTestId('save-bar-title')).toHaveTextContent('1 unsaved change')
        expect(screen.getByTestId('allowlist-save')).toHaveTextContent('Save')

        await user.click(screen.getByTestId('allowlist-back'))
        expect(await screen.findByTestId('vendor-pill-openai')).toHaveTextContent('3 of 4')
        expect(screen.getByTestId('save-bar-title')).toHaveTextContent('1 unsaved change')
    })
})
