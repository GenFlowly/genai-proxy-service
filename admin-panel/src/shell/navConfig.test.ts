import { describe, expect, it } from 'vitest'
import { findNavLocation, NAV_CARDS, rowCrumbs, searchNavCards, visibleNavCards } from './navConfig'

const rowKeys = (cards: ReturnType<typeof visibleNavCards>) => cards.flatMap((card) => card.rows.map((row) => row.key))

describe('nav config', () => {
    it('holds the four cards and every row of the design, in order', () => {
        expect(NAV_CARDS.map((card) => card.title)).toEqual(['Admin', 'System API keys', 'Providers', 'Agents'])
        expect(NAV_CARDS.map((card) => card.rows.map((row) => row.label))).toEqual([
            ['Overview', 'Customers', 'Reports', 'Maintenance'],
            ['LLM', 'Embeddings', 'Vector DB', 'Connectors'],
            ['Vendor allowlist', 'Usage rate card'],
            ['Agents', 'Instructions', 'Default actions'],
        ])
    })

    it('shows only the rows whose page exists', () => {
        const visible = visibleNavCards()
        expect(rowKeys(visible)).toEqual([
            'overview',
            'customers',
            'reports',
            'maintenance',
            'keys-llm',
            'keys-embeddings',
            'keys-vector-db',
            'vendor-allowlist',
            'usage-rate-card',
            'agents',
            'instructions',
            'default-actions',
        ])
        for (const hidden of ['keys-connectors']) {
            expect(rowKeys(visible)).not.toContain(hidden)
        }
    })

    it('leaves out a card none of whose rows has a page', () => {
        const cards = visibleNavCards([
            { key: 'future', title: 'Future', icon: '', rows: [{ key: 'later', label: 'Later', icon: '' }] },
            ...NAV_CARDS,
        ])
        expect(cards.map((card) => card.key)).not.toContain('future')
    })

    it.each([
        ['/overview', 'overview', ['Overview']],
        ['/customers', 'customers', ['Customers']],
        ['/customers/CU20EA760EBA18', 'customers', ['Customers']],
        ['/system-api-keys', 'keys-llm', ['System API keys', 'LLM']],
        ['/system-api-keys/embeddings', 'keys-embeddings', ['System API keys', 'Embeddings']],
        ['/vendor-allowlist', 'vendor-allowlist', ['Providers', 'Vendor allowlist']],
        ['/usage-rate-card', 'usage-rate-card', ['Usage rate card']],
        ['/reports', 'reports', ['Reports']],
        ['/maintenance', 'maintenance', ['Maintenance']],
        ['/default-agents', 'agents', ['Agents', 'Agents']],
        ['/default-agents/default-graph', 'agents', ['Agents', 'Agents']],
        ['/default-agents/agent/GRP123', 'agents', ['Agents', 'Agents']],
        ['/mappings', 'default-actions', ['Agents', 'Default actions']],
        ['/default-agents/mappings', 'default-actions', ['Agents', 'Default actions']],
        ['/instructions', 'instructions', ['Instructions']],
        ['/instructions/INS1', 'instructions', ['Instructions']],
        ['/instructions/new', 'instructions', ['Instructions']],
    ])('maps %s to its row', (path, rowKey, crumbs) => {
        const location = findNavLocation(path)
        expect(location?.row.key).toBe(rowKey)
        expect(location && rowCrumbs(location)).toEqual(crumbs)
    })

    it('maps no row for a URL outside the nav, nor for a lookalike prefix', () => {
        expect(findNavLocation('/nowhere')).toBeNull()
        expect(findNavLocation('/reports-archive')).toBeNull()
    })

    it('searches row labels across cards, and a card title keeps all its rows', () => {
        expect(rowKeys(searchNavCards(visibleNavCards(), 'rate'))).toEqual(['usage-rate-card'])
        expect(rowKeys(searchNavCards(visibleNavCards(), 'providers'))).toEqual(['vendor-allowlist', 'usage-rate-card'])
        expect(searchNavCards(visibleNavCards(), 'zzz')).toEqual([])
        expect(searchNavCards(visibleNavCards(), '  ')).toEqual(visibleNavCards())
    })
})
