import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { addUtcDays, longDate, utcDateText, utcToday } from '../lib/format'
import { TEST_TOKEN } from '../test/auth0Mock'
import { adminRoutes, freeCustomer } from '../test/fixtures'
import { callsTo, failure, mockApi } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

const PAGE = `/customers/${freeCustomer.customerId}`
const USAGE = '/api/v1/admin/customers/usage'
const CSV = '/api/v1/admin/customers/usage.csv'

const emptyUsage = (from: string, to: string) => ({
    customerId: freeCustomer.customerId,
    from,
    to,
    totals: {
        costUsd: 0, llmCostUsd: 0, embeddingCostUsd: 0, webSearchCostUsd: 0, llmRequests: 0, llmTokens: 0,
        embeddingCalls: 0, embeddingTokens: 0, vectorDbOperations: 0, webSearches: 0, webSearchCredits: 0,
    },
    llm: [],
    embeddings: [],
    vectorDb: [],
    webSearch: [],
    byDay: [],
    extraBuckets: [],
})

describe('the customer usage page', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    it('heads the page with the customer, the range and the cap state, then the tiles and usage by day', async () => {
        const fetchMock = mockApi(adminRoutes())
        renderApp(PAGE)

        expect(await screen.findByRole('heading', { level: 1, name: freeCustomer.email })).toBeInTheDocument()
        const main = within(screen.getByTestId('customer-usage-page'))
        expect(main.getByText('PAYGO')).toBeInTheDocument()
        expect(main.getByText(freeCustomer.customerId)).toBeInTheDocument()
        const range = await screen.findByTestId('usage-range')
        expect(within(range).getByTestId('usage-cap-state')).toHaveTextContent(`FREE cap reached · $1.00 of $1.00 today · resets ${utcDateText('2026-12-17')} 00:00 UTC`)
        expect(range).toHaveTextContent('Username nkrt')
        expect(range).toHaveTextContent(`Signed up ${longDate(freeCustomer.createdAt)}`)
        expect(range).toHaveTextContent('UTC days · dollars from the model catalog and the rate card')

        expect(await screen.findByTestId('usage-tile-total')).toHaveTextContent('$6.73')
        expect(screen.getByTestId('usage-tile-llm')).toHaveTextContent('$5.90214 requests · 2 vendors')
        expect(screen.getByTestId('usage-tile-embeddings')).toHaveTextContent('$0.521,184 calls · 9.6M tokens')
        expect(screen.getByTestId('usage-tile-web')).toHaveTextContent('$0.31estimate · 39 searches')
        expect(screen.getByTestId('usage-tile-vector')).toHaveTextContent('2,610calls · no dollar figure')
        expect(screen.getByTestId('usage-chart')).toBeInTheDocument()

        const today = utcToday()
        const [call] = callsTo(fetchMock, 'GET', USAGE)
        expect(call.url.searchParams.get('customerId')).toBe(freeCustomer.customerId)
        expect(call.url.searchParams.get('from')).toBe(addUtcDays(today, -29))
        expect(call.url.searchParams.get('to')).toBe(today)
    })

    it('lists LLM usage by vendor and model with every bucket, the vendor’s own as chips, and totals', async () => {
        mockApi(adminRoutes())
        renderApp(PAGE)

        const nano = await screen.findByTestId('usage-llm-row-openai-gpt-5.4-nano')
        const cells = Array.from(nano.querySelectorAll('td')).map((cell) => cell.textContent)
        expect(cells).toEqual([
            'gpt-5.4-nano', '98', '1.8M', '212,000', '640,000', '—', '38,000', '—',
            'accepted_prediction_tokens 1,204rejected_prediction_tokens 311', '$1.02',
        ])
        expect(screen.getByTestId('usage-llm-row-openai-gpt-realtime-2.1')).toHaveTextContent('142,000')
        expect(screen.getByTestId('usage-llm-row-anthropic-claude-sonnet-5-5')).toHaveTextContent('cache_5m 96,000')
        expect(screen.getByTestId('usage-llm-vendor-openai')).toHaveTextContent('OpenAI112$3.13')
        expect(screen.getByTestId('usage-llm-total')).toHaveTextContent('All vendors214')
        expect(screen.getByTestId('usage-llm-total')).toHaveTextContent('$5.90')
    })

    it('labels web search as an estimate and counts vector DB calls with no dollar figure', async () => {
        mockApi(adminRoutes())
        renderApp(PAGE)

        expect(await screen.findByTestId('usage-web-estimate')).toHaveTextContent('$0.31 estimate')
        expect(screen.getByTestId('usage-web')).toHaveTextContent('$ estimate')
        expect(screen.getByTestId('usage-web-row-basic')).toHaveTextContent('basic3131$0.25')
        expect(screen.getByTestId('usage-vector-db')).toHaveTextContent('no dollar figure')
        expect(screen.getByTestId('usage-vector-row-search')).toHaveTextContent('search1,84271%')
        expect(screen.getByTestId('usage-vector-row-insert')).toHaveTextContent('insert76829%')
        expect(screen.getByTestId('usage-embedding-row-voyage-voyage-3.5-lite')).toHaveTextContent('voyage-3.5-lite9127.6M$0.30')
    })

    it('reads another window from the presets and the date fields, refusing more than 90 days', async () => {
        const fetchMock = mockApi(adminRoutes())
        const { user } = renderApp(PAGE)

        await screen.findByTestId('usage-tile-total')
        await user.click(screen.getByTestId('usage-range-picker-preset-7d'))
        const today = utcToday()
        await waitFor(() => expect(callsTo(fetchMock, 'GET', USAGE).some((call) => call.url.searchParams.get('from') === addUtcDays(today, -6))).toBe(true))

        const before = callsTo(fetchMock, 'GET', USAGE).length
        fireEvent.change(screen.getByTestId('usage-range-picker-from'), { target: { value: addUtcDays(today, -119) } })
        expect(await screen.findByTestId('usage-range-error')).toHaveTextContent('Pick at most 90 days; this range has 120.')
        expect(screen.getByTestId('usage-export')).toBeDisabled()
        expect(callsTo(fetchMock, 'GET', USAGE)).toHaveLength(before)
    })

    it('says when a window has no usage', async () => {
        mockApi({
            ...adminRoutes(),
            [`GET ${USAGE}`]: ({ url }) => ({ body: emptyUsage(url.searchParams.get('from') ?? '', url.searchParams.get('to') ?? '') }),
        })
        renderApp(PAGE)

        const today = utcToday()
        expect(await screen.findByTestId('state-empty')).toHaveTextContent(`No usage from ${utcDateText(addUtcDays(today, -29))} to ${utcDateText(today)}`)
        expect(screen.getByTestId('usage-tile-total')).toHaveTextContent('$0.00')
        expect(screen.queryByTestId('usage-llm')).not.toBeInTheDocument()
        expect(screen.queryByTestId('usage-chart')).not.toBeInTheDocument()
    })

    it('exports the window as CSV through the Bearer header and saves it under the proxy’s name', async () => {
        const fetchMock = mockApi({ ...adminRoutes(), [`GET ${CSV}`]: { text: 'date,category\r\n', headers: { 'Content-Type': 'text/csv' } } })
        const createObjectURL = vi.fn((_blob: Blob) => 'blob:usage')
        const revokeObjectURL = vi.fn()
        Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: createObjectURL })
        Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: revokeObjectURL })
        const saved: string[] = []
        vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
            saved.push(this.download)
        })
        const { user } = renderApp(PAGE)

        await screen.findByTestId('usage-tile-total')
        await user.click(screen.getByTestId('usage-export'))

        await waitFor(() => expect(callsTo(fetchMock, 'GET', CSV)).toHaveLength(1))
        const [call] = callsTo(fetchMock, 'GET', CSV)
        const today = utcToday()
        const from = addUtcDays(today, -29)
        expect(call.headers.authorization).toBe(`Bearer ${TEST_TOKEN}`)
        expect(call.url.href).not.toContain(TEST_TOKEN)
        expect(call.url.searchParams.get('customerId')).toBe(freeCustomer.customerId)
        expect(call.url.searchParams.get('from')).toBe(from)
        expect(call.url.searchParams.get('to')).toBe(today)
        await waitFor(() => expect(saved).toEqual([`usage-${freeCustomer.customerId}-${from}-${today}.csv`]))
        expect(createObjectURL).toHaveBeenCalledWith(expect.objectContaining({ type: 'text/csv', size: 'date,category\r\n'.length }))
        expect(await screen.findByText(`Usage exported · ${utcDateText(from)} to ${utcDateText(today)}`)).toBeInTheDocument()
        await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:usage'))
    })

    it('shows a failed export with its request id', async () => {
        mockApi({ ...adminRoutes(), [`GET ${CSV}`]: failure('req-csv-500') })
        const { user } = renderApp(PAGE)

        await screen.findByTestId('usage-tile-total')
        await user.click(screen.getByTestId('usage-export'))
        expect(await screen.findByText('Internal server error · Request ID req-csv-500')).toBeInTheDocument()
    })

    it('keeps the customer in the dock with the cap state, the class and tier change and Export CSV', async () => {
        mockApi(adminRoutes())
        renderApp(PAGE)

        expect(await screen.findByTestId('customer-details')).toHaveTextContent(freeCustomer.customerId)
        expect(screen.getByTestId('customer-usage-card')).toHaveTextContent('At the cap')
        expect(screen.getByTestId('customer-change')).toBeInTheDocument()
        expect(screen.getByTestId('customer-export')).toHaveTextContent('Export CSV')
    })

    it('says when no customer has the id in the address', async () => {
        mockApi(adminRoutes())
        renderApp('/customers/CU000000000000')

        expect(await screen.findByTestId('state-empty')).toHaveTextContent('No customer has this id')
    })

    it('opens from a customer’s row on the Customers page', async () => {
        mockApi(adminRoutes())
        const { user } = renderApp('/customers')

        await user.type(await screen.findByTestId('customer-search'), freeCustomer.email)
        await user.click(screen.getByTestId('customer-search-submit'))
        await user.click(await screen.findByTestId(`customer-open-${freeCustomer.customerId}`))

        expect(await screen.findByRole('heading', { level: 1, name: freeCustomer.email })).toBeInTheDocument()
        expect(screen.getByTestId('breadcrumbs')).toHaveTextContent(`Customers${freeCustomer.email}`)
    })

    it('stacks tiles, bars and a row per vendor and model on a phone, with Export and the customer’s cards below', async () => {
        mockApi(adminRoutes())
        renderApp(PAGE, { phone: true })

        const row = await screen.findByTestId('usage-llm-row-openai-gpt-5.4-nano')
        expect(row).toHaveTextContent('OpenAI · gpt-5.4-nano$1.02')
        expect(row).toHaveTextContent('98 req · in 1.8M · out 212,000 · cache read 640,000 · reasoning 38,000 · accepted_prediction_tokens 1,204')
        expect(screen.getByTestId('usage-tile-total')).toBeInTheDocument()
        expect(screen.getByTestId('usage-chart')).toBeInTheDocument()
        const below = screen.getByTestId('customer-phone-dock')
        expect(within(below).getByTestId('usage-export')).toBeInTheDocument()
        expect(within(below).getByTestId('customer-change')).toBeInTheDocument()
    })
})
