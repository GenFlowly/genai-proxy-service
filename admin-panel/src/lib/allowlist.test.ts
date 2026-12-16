import { describe, expect, it } from 'vitest'
import {
    changeSummary,
    changesOf,
    clearPicked,
    contextText,
    draftOf,
    isAllowedModel,
    isLastAllowed,
    isSnapshot,
    modelTotals,
    pickShown,
    safePricingUrl,
    saveBody,
    setModelAllowed,
    setVendorOn,
    vendorPillText,
} from './allowlist'
import type { GetVendorAllowlistResponse } from '../services/vendorAllowlistService'

const data: GetVendorAllowlistResponse = {
    configured: true,
    vendors: [
        { id: 'openai', displayName: 'OpenAI', native: true, allowed: true, models: ['a', 'b'], modelCount: 4 },
        { id: 'anthropic', displayName: 'Anthropic', native: true, allowed: false, models: [], modelCount: 2 },
        { id: 'groq', displayName: 'Groq', native: false, allowed: true, modelCount: 3 },
    ],
}
const OPENAI = ['a', 'b', 'c', 'd']

describe('the allowlist draft', () => {
    it('reads the stored list, and a list never saved as every vendor on', () => {
        const draft = draftOf(data)
        expect([...draft.on]).toEqual(['openai', 'groq'])
        expect([...draft.picked.openai]).toEqual(['a', 'b'])
        expect(draft.picked.groq).toBeUndefined()

        const unsaved = draftOf({ ...data, configured: false, vendors: data.vendors.map((vendor) => ({ ...vendor, allowed: false })) })
        expect([...unsaved.on]).toEqual(['openai', 'anthropic', 'groq'])
    })

    it('treats nothing picked as every model allowed', () => {
        const draft = draftOf(data)
        expect(isAllowedModel(draft, 'groq', 'anything')).toBe(true)
        expect(isAllowedModel(draft, 'openai', 'a')).toBe(true)
        expect(isAllowedModel(draft, 'openai', 'c')).toBe(false)
    })

    it('hiding one model of "every model" picks all the others', () => {
        const draft = setModelAllowed(draftOf(data), 'groq', 'y', false, ['x', 'y', 'z'])
        expect([...draft.picked.groq]).toEqual(['x', 'z'])
        expect(setModelAllowed(draftOf(data), 'groq', 'y', true, ['x', 'y', 'z'])).toEqual(draftOf(data))
    })

    it('never hides the last picked model', () => {
        let draft = setModelAllowed(draftOf(data), 'openai', 'a', false, OPENAI)
        expect([...draft.picked.openai]).toEqual(['b'])
        expect(isLastAllowed(draft, 'openai', 'b', OPENAI)).toBe(true)
        expect(isLastAllowed(draftOf(data), 'groq', 'x', ['x'])).toBe(true)
        expect(isLastAllowed(draftOf(data), 'groq', 'x', ['x', 'y'])).toBe(false)
        draft = setModelAllowed(draft, 'openai', 'b', false, OPENAI)
        expect([...draft.picked.openai]).toEqual(['b'])
    })

    it('Select all picks the shown models, Clear goes back to every model', () => {
        const fromAll = pickShown(draftOf(data), 'groq', ['x'])
        expect([...fromAll.picked.groq]).toEqual(['x'])
        const added = pickShown(draftOf(data), 'openai', ['c'])
        expect([...added.picked.openai]).toEqual(['a', 'b', 'c'])
        expect(clearPicked(added, 'openai').picked.openai).toBeUndefined()
    })

    it('counts each flipped switch and names the change', () => {
        const baseline = draftOf(data)
        let draft = setModelAllowed(baseline, 'openai', 'c', true, OPENAI)
        draft = setVendorOn(draft, 'anthropic', true)
        draft = setVendorOn(draft, 'groq', false)
        const names = (vendor: string) => (vendor === 'openai' ? OPENAI : undefined)

        const changes = changesOf(data.vendors, baseline, draft, names)

        expect(changes.map((change) => [change.vendor.id, change.count])).toEqual([['openai', 1], ['anthropic', 1], ['groq', 1]])
        expect(changeSummary(changes, draft)).toBe('OpenAI: 3 of 4 models · Anthropic on · Groq hidden')
        expect(changeSummary(changes, draft, 1)).toBe('OpenAI: 3 of 4 models · 2 more')
    })

    it('counts a cleared list by the models it shows again, and once when the names are not loaded', () => {
        const baseline = draftOf(data)
        const cleared = clearPicked(baseline, 'openai')
        expect(changesOf(data.vendors, baseline, cleared, () => OPENAI)[0].count).toBe(2)
        expect(changesOf(data.vendors, baseline, cleared, () => undefined)[0].count).toBe(1)
        expect(changeSummary(changesOf(data.vendors, baseline, cleared, () => OPENAI), cleared)).toBe('OpenAI: all models')
        expect(changesOf(data.vendors, baseline, baseline, () => OPENAI)).toEqual([])
    })

    it('shows each vendor pill and the totals of the visible vendors', () => {
        const draft = draftOf(data)
        expect(data.vendors.map((vendor) => vendorPillText(draft, vendor))).toEqual(['2 of 4', 'off', 'All models'])
        expect(modelTotals(draft, data.vendors)).toEqual({ allowed: 5, total: 7 })
    })

    it('saves each vendor switched on with its picked models, in the list order', () => {
        const draft = setVendorOn(draftOf(data), 'anthropic', true)
        expect(saveBody(draft, data.vendors)).toEqual([
            { id: 'openai', models: ['a', 'b'] },
            { id: 'anthropic', models: [] },
            { id: 'groq', models: [] },
        ])
    })
})

describe('the models table helpers', () => {
    it('spots dated and numbered releases', () => {
        const snapshots = [
            'claude-3-5-sonnet-20241022', 'gpt-4o-2024-08-06', 'gpt-4-0613', 'gpt-3.5-turbo-0125', 'command-r-08-2024',
            'gemini-2.5-pro-preview-06-05', 'gemini-1.5-pro-002', 'mistral-large-2411', 'claude-3-opus@20240229',
        ]
        const releases = ['gpt-5.4', 'gpt-4o', 'claude-opus-5-5', 'llama-3.3-70b-versatile', 'gemini-2.5-pro', 'o4-mini', 'grok-4', 'mistral-large-latest', 'qwen-2.5-72b']
        snapshots.forEach((name) => expect(isSnapshot(name), name).toBe(true))
        releases.forEach((name) => expect(isSnapshot(name), name).toBe(false))
    })

    it('writes context windows short', () => {
        expect([1_050_000, 200_000, 8_192, 512, null, 0].map(contextText)).toEqual(['1.1M', '200k', '8k', '512', '—', '—'])
    })

    it('lets only an absolute https URL become a link', () => {
        expect(safePricingUrl('https://openai.com/api/pricing/')).toBe('https://openai.com/api/pricing/')
        expect(safePricingUrl('javascript:alert(1)')).toBeNull()
        expect(safePricingUrl('http://example.com')).toBeNull()
        expect(safePricingUrl('https://user:pw@example.com/')).toBeNull()
        expect(safePricingUrl('/relative')).toBeNull()
        expect(safePricingUrl(null)).toBeNull()
    })
})
