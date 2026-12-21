import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { shortDate } from '../lib/format'
import { adminRoutes, keyList, openaiFreeKey, systemKey, voyageFreeKey } from '../test/fixtures'
import { callsTo, failure, mockApi, pending } from '../test/fetchMock'
import { positionedAncestor } from '../test/layout'
import { renderApp } from '../test/renderApp'
import table from '../components/AdminTable.module.css'

const LLM_KEYS = 'GET /api/v1/admin/system-api-keys?kind=LLM'
const DAY_MS = 24 * 60 * 60 * 1000

const openaiPaid = systemKey({ keyId: 'SAK0b1b2c3d4e5f', label: 'openai-paid-01', aiVendor: 'openai', tier: 'PAID', keyLast4: '9c1d' })
const openaiRetired = systemKey({ keyId: 'SAK0c1b2c3d4e5f', label: 'openai-free-00', aiVendor: 'openai', status: 'RETIRED', retireAt: '2026-11-20T10:00:00Z' })
const anthropicAny = systemKey({ keyId: 'SAK2a1b2c3d4e5f', label: 'anthropic-any-01', aiVendor: 'anthropic', tier: 'ANY', keyLast4: '77ab' })
const anthropicRetiring = systemKey({
    keyId: 'SAK2b1b2c3d4e5f',
    label: 'anthropic-any-00',
    aiVendor: 'anthropic',
    tier: 'ANY',
    status: 'RETIRING',
    retireAt: '2026-12-22T10:00:00Z',
})
const xaiInvalid = systemKey({
    keyId: 'SAK4a1b2c3d4e5f',
    label: 'xai-free-01',
    aiVendor: 'xai',
    keyLast4: '3b9f',
    status: 'INVALID',
    invalidAt: '2026-12-14T08:00:00Z',
    invalidReason: 'Rejected by the vendor on validation: 401',
    usage: null,
})

const llmKeys = keyList('LLM', [openaiFreeKey, openaiPaid, openaiRetired, anthropicAny, anthropicRetiring, xaiInvalid])

const usageOf = (keyId: string) => ({
    body: {
        keyId,
        days: 30,
        from: '2026-11-17',
        to: '2026-12-16',
        totals: { inputTokens: 3_000_000, outputTokens: 600_000, cacheReadTokens: 200_000, cacheWriteTokens: 0, requestCount: 12_480, costUsd: 84.2 },
        daily: [
            { date: '2026-12-15', totals: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, requestCount: 20, costUsd: 3.1 } },
            { date: '2026-12-16', totals: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, requestCount: 10, costUsd: 1.4 } },
        ],
        byModel: [{ model: 'gpt-5.4-nano', totals: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0, requestCount: 30, costUsd: 84.2 } }],
    },
})

function routes(extra = {}) {
    return {
        ...adminRoutes(),
        'GET /api/v1/admin/vendor-allowlist': {
            body: {
                configured: true,
                vendors: [
                    { id: 'openai', displayName: 'OpenAI', native: true, allowed: true },
                    { id: 'anthropic', displayName: 'Anthropic', native: true, allowed: true },
                    { id: 'gemini', displayName: 'Google Gemini', native: true, allowed: true },
                    { id: 'xai', displayName: 'xAI', native: true, allowed: true },
                ],
            },
        },
        [LLM_KEYS]: llmKeys,
        [`GET /api/v1/admin/system-api-keys/${openaiFreeKey.keyId}/usage?days=30`]: usageOf(openaiFreeKey.keyId),
        [`GET /api/v1/admin/system-api-keys/${openaiPaid.keyId}/usage?days=30`]: usageOf(openaiPaid.keyId),
        ...extra,
    }
}

describe('the LLM keys page', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('shows a card per vendor with its keys, counts and 30-day spend', async () => {
        mockApi(routes())
        renderApp('/system-api-keys')

        expect(await screen.findByRole('heading', { level: 1, name: 'LLM keys' })).toBeInTheDocument()
        expect(await screen.findByTestId('keys-count')).toHaveTextContent('5 keys · 3 vendors')
        expect(screen.getByTestId('keys-month')).toHaveTextContent('$205.25 this month')

        const openai = screen.getByTestId('vendor-card-openai')
        expect(openai).toHaveTextContent('OpenAI')
        expect(openai).toHaveTextContent('2 active')
        expect(openai).toHaveTextContent('native')
        expect(openai).toHaveTextContent('30 days · $252.60 · 10.8M tokens')
        const row = within(openai).getByTestId(`key-row-${openaiFreeKey.keyId}`)
        expect(row).toHaveTextContent('openai-free-01')
        expect(row).toHaveTextContent('…4f2a')
        expect(row).toHaveTextContent('FREE')
        expect(row).toHaveTextContent('gpt-5.4-nano')
        expect(row).toHaveTextContent('Active')
        expect(row).toHaveTextContent('$84.20')
        expect(row).toHaveTextContent('3.6M tokens')
        expect(within(openai).getByTestId(`key-row-${openaiPaid.keyId}`)).toHaveTextContent('Any model')
        expect(screen.getByTestId('vendor-card-anthropic')).toHaveTextContent('1 active1 retiring')
    })

    it('shows a first-class vendor without keys as an empty card with its own Add key', async () => {
        mockApi(routes())
        renderApp('/system-api-keys')

        const gemini = await screen.findByTestId('vendor-card-gemini')
        expect(gemini).toHaveTextContent('no key')
        expect(within(gemini).getByTestId('vendor-empty-gemini')).toHaveTextContent(
            'No key. PAYGO customers get no titles, personas or chat on Google Gemini until one is added.'
        )
        expect(within(gemini).getByTestId('add-key-gemini')).toBeInTheDocument()
    })

    it('marks an invalid key and replaces it through the inline form, retiring it at once', async () => {
        const fetchMock = mockApi(routes({
            [`POST /api/v1/admin/system-api-keys/${xaiInvalid.keyId}/rotate`]: {
                status: 201,
                body: {
                    key: systemKey({ keyId: 'SAK4b1b2c3d4e5f', label: 'xai-free-02', aiVendor: 'xai' }),
                    previous: { ...xaiInvalid, status: 'RETIRED', retireAt: '2026-12-16T10:00:00Z' },
                },
            },
        }))
        const { user } = renderApp('/system-api-keys')

        const xai = await screen.findByTestId('vendor-card-xai')
        expect(xai).toHaveTextContent('key invalid')
        expect(within(xai).getByTestId(`key-status-${xaiInvalid.keyId}`)).toHaveTextContent(`Invalid · since ${shortDate(xaiInvalid.invalidAt as string)}`)
        await user.click(within(xai).getByTestId(`key-primary-${xaiInvalid.keyId}`))

        const form = within(xai).getByTestId(`rotate-form-${xaiInvalid.keyId}`)
        expect(form).toHaveTextContent('Replace xai-free-01')
        expect(within(form).getByTestId('rotate-key-note')).toHaveTextContent('The new key keeps FREE. xai-free-01 retires at once.')
        await user.type(within(form).getByTestId('rotate-key-api-key'), 'xai-new-key-123456')
        await user.click(within(form).getByTestId('rotate-key-save'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', `/api/v1/admin/system-api-keys/${xaiInvalid.keyId}/rotate`)).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', `/api/v1/admin/system-api-keys/${xaiInvalid.keyId}/rotate`)[0].body).toEqual({ apiKey: 'xai-new-key-123456', graceDays: 7 })
        expect(await screen.findByText('xai-free-02 is active. xai-free-01 is retired.')).toBeInTheDocument()
        await waitFor(() => expect(screen.queryByTestId(`rotate-form-${xaiInvalid.keyId}`)).not.toBeInTheDocument())
    })

    it('scrolls only a wide key table sideways, never the card that holds the Add and Rotate forms', async () => {
        mockApi(routes())
        const { user } = renderApp('/system-api-keys')

        const openai = await screen.findByTestId('vendor-card-openai')
        const keyTable = within(openai).getByRole('table')
        const scrollBox = keyTable.parentElement as HTMLElement
        expect(scrollBox).toHaveClass(table.scroll)
        expect(getComputedStyle(scrollBox).overflowX).toBe('auto')
        // The hidden Actions header is laid out against the scroll box, so it can't widen the card
        expect(positionedAncestor(within(keyTable).getByText('Actions'))).toBe(scrollBox)

        await user.click(within(openai).getByTestId('add-key-openai'))
        expect(scrollBox).not.toContainElement(within(openai).getByTestId('add-key-form'))
        await user.click(within(openai).getByTestId(`key-primary-${openaiFreeKey.keyId}`))
        expect(scrollBox).not.toContainElement(within(openai).getByTestId(`rotate-form-${openaiFreeKey.keyId}`))
    })

    it('rotates an active key with the grace period picked, keeping its tier and lock', async () => {
        const retireAt = new Date(Date.now() + 14 * DAY_MS).toISOString()
        const fetchMock = mockApi(routes({
            [`POST /api/v1/admin/system-api-keys/${openaiFreeKey.keyId}/rotate`]: {
                status: 201,
                body: {
                    key: systemKey({ keyId: 'SAK0d1b2c3d4e5f', label: 'openai-free-02', aiVendor: 'openai' }),
                    previous: { ...openaiFreeKey, status: 'RETIRING', retireAt },
                },
            },
        }))
        const { user } = renderApp('/system-api-keys')

        await user.click(await screen.findByTestId(`key-primary-${openaiFreeKey.keyId}`))
        const form = screen.getByTestId(`rotate-form-${openaiFreeKey.keyId}`)
        expect(within(form).getByTestId('rotate-key-save')).toBeDisabled()
        await user.selectOptions(within(form).getByTestId('rotate-key-grace'), '14')
        expect(within(form).getByTestId('rotate-key-note')).toHaveTextContent(
            `The new key keeps FREE and the gpt-5.4-nano lock. openai-free-01 retires on ${shortDate(retireAt)}.`
        )
        await user.type(within(form).getByTestId('rotate-key-api-key'), 'sk-short')
        expect(within(form).getByTestId('rotate-key-save')).toBeEnabled()
        await user.type(within(form).getByTestId('rotate-key-api-key'), '-and-long')
        await user.click(within(form).getByTestId('rotate-key-save'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', `/api/v1/admin/system-api-keys/${openaiFreeKey.keyId}/rotate`)).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', `/api/v1/admin/system-api-keys/${openaiFreeKey.keyId}/rotate`)[0].body).toEqual({
            apiKey: 'sk-short-and-long',
            graceDays: 14,
        })
        expect(await screen.findByText(`openai-free-02 is active. openai-free-01 retires on ${shortDate(retireAt)}.`)).toBeInTheDocument()
    })

    it('retires a retiring key now, after RETIRE is typed', async () => {
        const fetchMock = mockApi(routes({
            [`POST /api/v1/admin/system-api-keys/${anthropicRetiring.keyId}/retire`]: { body: { ...anthropicRetiring, status: 'RETIRED' } },
        }))
        const { user } = renderApp('/system-api-keys')

        const row = await screen.findByTestId(`key-row-${anthropicRetiring.keyId}`)
        expect(within(row).getByTestId(`key-status-${anthropicRetiring.keyId}`)).toHaveTextContent(`Retiring · until ${shortDate(anthropicRetiring.retireAt as string)}`)
        await user.click(within(row).getByTestId(`key-primary-${anthropicRetiring.keyId}`))
        expect(await screen.findByRole('heading', { name: 'Retire anthropic-any-00 now?' })).toBeInTheDocument()
        await user.type(screen.getByTestId('confirm-dialog-input'), 'RETIRE')
        await user.click(screen.getByTestId('confirm-dialog-confirm'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', `/api/v1/admin/system-api-keys/${anthropicRetiring.keyId}/retire`)).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', `/api/v1/admin/system-api-keys/${anthropicRetiring.keyId}/retire`)[0].body).toEqual({ now: true })
        expect(await screen.findByText('anthropic-any-00 is retired')).toBeInTheDocument()
    })

    it('warns before the only active key of a vendor is retired', async () => {
        const fetchMock = mockApi(routes())
        const { user } = renderApp('/system-api-keys')

        await user.click(await screen.findByTestId(`key-more-${anthropicAny.keyId}`))
        await user.click(await screen.findByTestId(`key-retire-${anthropicAny.keyId}`))
        const dialog = await screen.findByTestId('confirm-dialog')
        expect(dialog).toHaveTextContent('It keeps serving in-flight and new requests for 7 days, then retires for good.')
        expect(dialog).toHaveTextContent('It is the only active Anthropic key, so PAYGO customers lose Anthropic until another is added.')
        await user.click(screen.getByTestId('confirm-dialog-cancel'))
        expect(callsTo(fetchMock, 'POST', `/api/v1/admin/system-api-keys/${anthropicAny.keyId}/retire`)).toHaveLength(0)
    })

    it('adds a key to a vendor’s card with its tier and a lock from the provider catalog', async () => {
        const created = systemKey({ keyId: 'SAK0e1b2c3d4e5f', label: 'openai-paid-02', aiVendor: 'openai', tier: 'PAID', lockedModel: 'gpt-5.4' })
        const fetchMock = mockApi(routes({ 'POST /api/v1/admin/system-api-keys': { status: 201, body: created } }))
        const { user } = renderApp('/system-api-keys')

        await user.click(await screen.findByTestId('add-key-openai'))
        const form = within(screen.getByTestId('vendor-card-openai')).getByTestId('add-key-form')
        expect(form).toHaveTextContent('Add an OpenAI key')
        await user.type(within(form).getByTestId('add-key-api-key'), 'sk-test-new-key')
        await user.click(within(form).getByTestId('add-key-tier-option-PAID'))
        const lock = await within(form).findByRole('combobox')
        await waitFor(() => expect(within(lock).getByRole('option', { name: 'gpt-5.4' })).toBeInTheDocument())
        await user.selectOptions(lock, 'gpt-5.4')
        expect(within(form).getByTestId('add-key-label')).toHaveAttribute('placeholder', 'openai-paid-nn')
        await user.click(within(form).getByTestId('add-key-save'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/admin/system-api-keys')).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', '/api/v1/admin/system-api-keys')[0].body).toEqual({
            kind: 'LLM',
            aiVendor: 'openai',
            apiKey: 'sk-test-new-key',
            tier: 'PAID',
            lockedModel: 'gpt-5.4',
        })
        expect(await screen.findByText('openai-paid-02 added and active')).toBeInTheDocument()
        await waitFor(() => expect(screen.queryByTestId('add-key-form')).not.toBeInTheDocument())
    })

    it('names each tier option of the Add key forms by its own label for screen readers', async () => {
        mockApi(routes())
        const { user } = renderApp('/system-api-keys')

        await user.click(await screen.findByTestId('add-key-openai'))
        const tiers = within(screen.getByTestId('add-key-form')).getByRole('group', { name: 'Tier' })
        expect(within(tiers).getAllByRole('button').map((option) => option.getAttribute('aria-label'))).toEqual(['Toggle FREE', 'Toggle PAID', 'Toggle Any'])
        expect(within(tiers).getByRole('button', { name: 'Toggle FREE' })).toHaveAttribute('aria-pressed', 'true')

        await user.click(screen.getByTestId('add-key'))
        const headerTiers = within(screen.getByTestId('add-key-card')).getByRole('group', { name: 'Tier' })
        expect(within(headerTiers).getByRole('button', { name: 'Toggle PAID' })).toHaveAttribute('aria-pressed', 'false')
    })

    it('keeps the form open with the vendor’s reason when it rejects a key, and the key field ready for another', async () => {
        const fetchMock = mockApi(routes({
            'POST /api/v1/admin/system-api-keys': {
                status: 400,
                body: { error: 'openai rejected this key', code: 'ADMIN_KEY_REJECTED', params: { vendor: 'openai' }, detail: 'Incorrect API key provided' },
                headers: { 'X-Request-Id': 'req-add' },
            },
        }))
        const { user } = renderApp('/system-api-keys')

        await user.click(await screen.findByTestId('add-key-openai'))
        const form = screen.getByTestId('add-key-form')
        const field = within(form).getByTestId('add-key-api-key')
        await user.type(field, 'sk-wrong-key')
        await user.click(within(form).getByTestId('add-key-save'))

        expect(await screen.findByText('openai rejected this key: Incorrect API key provided · Request ID req-add')).toBeInTheDocument()
        expect(screen.getByTestId('add-key-form')).toBeInTheDocument()
        await waitFor(() => expect(field).toHaveFocus())
        expect(field).toBeEnabled()
        expect(field).toHaveValue('')
        expect(within(form).getByTestId('add-key-save')).toBeDisabled()

        await user.keyboard('sk-another-key')
        expect(field).toHaveValue('sk-another-key')
        await user.click(within(form).getByTestId('add-key-save'))
        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/admin/system-api-keys')).toHaveLength(2))
        expect(callsTo(fetchMock, 'POST', '/api/v1/admin/system-api-keys')[1].body).toMatchObject({ apiKey: 'sk-another-key' })
    })

    it('keeps the pasted key when the vendor check could not run', async () => {
        mockApi(routes({
            'POST /api/v1/admin/system-api-keys': failure('req-down', 503, 'ADMIN_KEY_VALIDATION_UNAVAILABLE'),
        }))
        const { user } = renderApp('/system-api-keys')

        await user.click(await screen.findByTestId('add-key-openai'))
        const form = screen.getByTestId('add-key-form')
        await user.type(within(form).getByTestId('add-key-api-key'), 'sk-maybe-good-key')
        await user.click(within(form).getByTestId('add-key-save'))

        expect(await screen.findByText('The key can’t be checked right now. Try again shortly. · Request ID req-down')).toBeInTheDocument()
        expect(within(form).getByTestId('add-key-api-key')).toHaveValue('sk-maybe-good-key')
        expect(within(form).getByTestId('add-key-api-key')).toBeEnabled()
    })

    it('clears a rejected replacement key in the Rotate form', async () => {
        mockApi(routes({
            [`POST /api/v1/admin/system-api-keys/${xaiInvalid.keyId}/rotate`]: {
                status: 400,
                body: { error: 'xai rejected this key', code: 'ADMIN_KEY_REJECTED', params: { vendor: 'xai' } },
            },
        }))
        const { user } = renderApp('/system-api-keys')

        const xai = await screen.findByTestId('vendor-card-xai')
        await user.click(within(xai).getByTestId(`key-primary-${xaiInvalid.keyId}`))
        const form = within(xai).getByTestId(`rotate-form-${xaiInvalid.keyId}`)
        const field = within(form).getByTestId('rotate-key-api-key')
        await user.type(field, 'xai-refused-key-123')
        await user.click(within(form).getByTestId('rotate-key-save'))

        expect(await screen.findByText('xai rejected this key')).toBeInTheDocument()
        await waitFor(() => expect(field).toHaveFocus())
        expect(field).toBeEnabled()
        expect(field).toHaveValue('')
    })

    it('adds a key from the heading, for any vendor of the catalog', async () => {
        const created = systemKey({ keyId: 'SAK3a1b2c3d4e5f', label: 'gemini-free-01', aiVendor: 'gemini' })
        const fetchMock = mockApi(routes({ 'POST /api/v1/admin/system-api-keys': { status: 201, body: created } }))
        const { user } = renderApp('/system-api-keys')

        await user.click(await screen.findByTestId('add-key'))
        const card = screen.getByTestId('add-key-card')
        expect(within(card).getByTestId('add-key-save')).toBeDisabled()
        await user.selectOptions(within(card).getByTestId('add-key-vendor'), 'gemini')
        await user.type(within(card).getByTestId('add-key-api-key'), 'AIza-test-key')
        await user.type(within(card).getByTestId('add-key-label'), 'gemini-free-01')
        await user.click(within(card).getByTestId('add-key-save'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/admin/system-api-keys')).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', '/api/v1/admin/system-api-keys')[0].body).toEqual({
            kind: 'LLM',
            aiVendor: 'gemini',
            apiKey: 'AIza-test-key',
            label: 'gemini-free-01',
            tier: 'FREE',
        })
    })

    it('shows the selected key in the dock: details, usage by day and model, month to date', async () => {
        mockApi(routes())
        const { user } = renderApp('/system-api-keys')

        const details = await screen.findByTestId('key-dock-details')
        expect(details).toHaveTextContent('openai-free-01')
        expect(details).toHaveTextContent('OpenAI · …4f2a')
        expect(details).toHaveTextContent('gpt-5.4-nano')
        expect(within(details).getByTestId('key-dock-status')).toHaveTextContent('Active since')
        expect(details).toHaveTextContent('CUADMIN')
        expect(await screen.findByTestId('key-dock-chart')).toBeInTheDocument()
        expect(screen.getByTestId('key-dock-30-days')).toHaveTextContent('$84.20 · 3.6M tokens · 12,480 requests')
        expect(screen.getByTestId('key-dock-month')).toHaveTextContent('$41.05 · 1.7M tokens')
        expect(screen.getByTestId('key-dock-by-model')).toHaveTextContent('gpt-5.4-nano $84.20 (locked)')
        expect(screen.getByTestId('key-dock-rotate')).toHaveTextContent('Rotate key')
        expect(screen.getByTestId('key-dock-standby')).toBeInTheDocument()

        await user.click(screen.getByTestId(`key-row-${openaiPaid.keyId}`))
        await waitFor(() => expect(screen.getByTestId('key-dock-details')).toHaveTextContent('openai-paid-01'))
        expect(screen.getByTestId(`key-row-${openaiPaid.keyId}`)).toHaveAttribute('aria-selected', 'true')

        await user.click(screen.getByTestId('key-dock-rotate'))
        expect(screen.getByTestId(`rotate-form-${openaiPaid.keyId}`)).toBeInTheDocument()
    })

    it('moves a key to standby after STANDBY is typed, and activates a standby key at once', async () => {
        const standby = systemKey({ keyId: 'SAK0f1b2c3d4e5f', label: 'openai-free-03', aiVendor: 'openai', status: 'STANDBY' })
        const fetchMock = mockApi(routes({
            [LLM_KEYS]: keyList('LLM', [openaiFreeKey, standby]),
            [`PATCH /api/v1/admin/system-api-keys/${openaiFreeKey.keyId}`]: { body: { ...openaiFreeKey, status: 'STANDBY' } },
            [`PATCH /api/v1/admin/system-api-keys/${standby.keyId}`]: { body: { ...standby, status: 'ACTIVE' } },
        }))
        const { user } = renderApp('/system-api-keys')

        await user.click(await screen.findByTestId(`key-more-${openaiFreeKey.keyId}`))
        await user.click(await screen.findByTestId(`key-standby-${openaiFreeKey.keyId}`))
        expect(await screen.findByRole('heading', { name: 'Move openai-free-01 to standby?' })).toBeInTheDocument()
        await user.type(screen.getByTestId('confirm-dialog-input'), 'STANDBY')
        await user.click(screen.getByTestId('confirm-dialog-confirm'))
        await waitFor(() => expect(callsTo(fetchMock, 'PATCH', `/api/v1/admin/system-api-keys/${openaiFreeKey.keyId}`)).toHaveLength(1))
        expect(callsTo(fetchMock, 'PATCH', `/api/v1/admin/system-api-keys/${openaiFreeKey.keyId}`)[0].body).toEqual({ status: 'STANDBY' })
        expect(await screen.findByText('openai-free-01 is on standby')).toBeInTheDocument()

        expect(screen.getByTestId(`key-primary-${standby.keyId}`)).toHaveTextContent('Activate')
        await user.click(screen.getByTestId(`key-primary-${standby.keyId}`))
        await waitFor(() => expect(callsTo(fetchMock, 'PATCH', `/api/v1/admin/system-api-keys/${standby.keyId}`)).toHaveLength(1))
        expect(callsTo(fetchMock, 'PATCH', `/api/v1/admin/system-api-keys/${standby.keyId}`)[0].body).toEqual({ status: 'ACTIVE' })
        expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument()
    })

    it('validates a key again and says when the vendor refuses it', async () => {
        mockApi(routes({
            [`POST /api/v1/admin/system-api-keys/${openaiFreeKey.keyId}/validate`]: {
                body: { key: { ...openaiFreeKey, status: 'INVALID' }, valid: false, detail: 'Incorrect API key provided' },
            },
        }))
        const { user } = renderApp('/system-api-keys')

        await user.click(await screen.findByTestId('key-dock-validate'))
        expect(await screen.findByText('OpenAI rejected openai-free-01: Incorrect API key provided. It is marked invalid.')).toBeInTheDocument()
    })

    it('folds retired keys away until asked', async () => {
        mockApi(routes())
        const { user } = renderApp('/system-api-keys')

        const openai = await screen.findByTestId('vendor-card-openai')
        expect(within(openai).queryByTestId(`key-row-${openaiRetired.keyId}`)).not.toBeInTheDocument()
        await user.click(within(openai).getByTestId('toggle-retired-openai'))
        expect(within(openai).getByTestId(`key-status-${openaiRetired.keyId}`)).toHaveTextContent('Retired')
        expect(within(openai).getByTestId('toggle-retired-openai')).toHaveTextContent('Hide retired keys')
    })

    it('refreshes the model catalog from the heading', async () => {
        const fetchMock = mockApi(routes({ 'POST /api/v1/admin/model-catalog/refresh': { body: { modelsStored: { OPENAI: '12', CLAUDE: '4' } } } }))
        const { user } = renderApp('/system-api-keys')

        await user.click(await screen.findByTestId('refresh-model-catalog'))
        expect(await screen.findByText('Model catalog refreshed · 16 models')).toBeInTheDocument()
        expect(callsTo(fetchMock, 'POST', '/api/v1/admin/model-catalog/refresh')).toHaveLength(1)
    })

    it('shows the keys in flight and a failed read with its request id', async () => {
        mockApi(routes({ [LLM_KEYS]: pending }))
        const loading = renderApp('/system-api-keys')
        expect(await screen.findByTestId('state-loading')).toHaveTextContent('Loading keys…')
        loading.unmount()

        clearEtagCache()
        mockApi(routes({ [LLM_KEYS]: failure('req-keys-500') }))
        renderApp('/system-api-keys')
        expect(await screen.findByTestId('state-error')).toHaveTextContent('Internal server error · Request ID req-keys-500')
    })

    it('stacks the keys on a phone, with a filter and Add key above them and no dock', async () => {
        mockApi(routes())
        const { user } = renderApp('/system-api-keys', { phone: true })

        const row = await screen.findByTestId(`key-row-${openaiFreeKey.keyId}`)
        expect(row).toHaveTextContent('openai-free-01')
        expect(row).toHaveTextContent('$84.20')
        expect(screen.getByTestId('add-key')).toBeInTheDocument()
        expect(screen.queryByTestId('key-dock-details')).not.toBeInTheDocument()

        await user.type(screen.getByTestId('keys-filter'), 'anthropic')
        expect(screen.queryByTestId('vendor-card-openai')).not.toBeInTheDocument()
        expect(screen.getByTestId('vendor-card-anthropic')).toBeInTheDocument()
    })
})

describe('the Embedding keys page', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('shows Voyage, OpenAI and Gemini, the ones without a key as empty cards', async () => {
        mockApi(adminRoutes())
        renderApp('/system-api-keys/embeddings')

        expect(await screen.findByRole('heading', { level: 1, name: 'Embedding keys' })).toBeInTheDocument()
        const voyage = await screen.findByTestId('vendor-card-voyage')
        expect(within(voyage).getByTestId(`key-row-${voyageFreeKey.keyId}`)).toHaveTextContent('voyage-3.5-lite')
        expect(screen.getByTestId('vendor-empty-openai')).toHaveTextContent('No key. PAYGO customers cannot encode with OpenAI until one is added.')
        expect(screen.getByTestId('vendor-empty-gemini')).toBeInTheDocument()
        expect(screen.queryByTestId('refresh-model-catalog')).not.toBeInTheDocument()
    })

    it('names each tier option of the Add key form by its own label for screen readers', async () => {
        mockApi(adminRoutes())
        const { user } = renderApp('/system-api-keys/embeddings')

        await user.click(await screen.findByTestId('add-key-voyage'))
        const tiers = within(screen.getByTestId('add-key-form')).getByRole('group', { name: 'Tier' })
        expect(within(tiers).getAllByRole('button').map((option) => option.getAttribute('aria-label'))).toEqual(['Toggle FREE', 'Toggle PAID', 'Toggle Any'])
    })

    it('adds an embedding key with a typed model lock', async () => {
        const fetchMock = mockApi({
            ...adminRoutes(),
            'POST /api/v1/admin/system-api-keys': {
                status: 201,
                body: { ...voyageFreeKey, keyId: 'SAK1b1b2c3d4e5f', label: 'voyage-paid-01', tier: 'PAID', lockedModel: 'voyage-3.5' },
            },
        })
        const { user } = renderApp('/system-api-keys/embeddings')

        await user.click(await screen.findByTestId('add-key-voyage'))
        const form = screen.getByTestId('add-key-form')
        await user.type(within(form).getByTestId('add-key-api-key'), 'pa-test-voyage-key')
        await user.click(within(form).getByTestId('add-key-tier-option-PAID'))
        await user.type(within(form).getByTestId('add-key-lock'), 'voyage-3.5')
        await user.click(within(form).getByTestId('add-key-save'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/admin/system-api-keys')).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', '/api/v1/admin/system-api-keys')[0].body).toEqual({
            kind: 'EMBEDDING',
            aiVendor: 'voyage',
            apiKey: 'pa-test-voyage-key',
            tier: 'PAID',
            lockedModel: 'voyage-3.5',
        })
        expect(callsTo(fetchMock, 'GET', '/api/v1/providers')).toHaveLength(0)
    })
})
