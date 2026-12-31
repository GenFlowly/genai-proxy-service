import type { KnowledgeItem, StatusPillKind } from '@genflowly/component-library'
import { AIVendor, catalogIdFor } from '../constants/vendors'
import { ICONS } from '../constants/icons'
import {
    SystemApiKey,
    SystemApiKeyListResponse,
    SystemApiKeyUsageTotals,
    SystemKeyKind,
    SystemKeyStatus,
    SystemKeyTier,
} from '../models/systemApiKeys.models'
import { shortDate } from './format'

/** What differs between the LLM and Embeddings pages; everything else is the same page. */
export interface KeyPage {
    kind: SystemKeyKind
    title: string
    icon: string
    /** Vendors that get a card even without keys, as provider ids. */
    shownVendors: string[]
    /** Whether only [shownVendors] may hold keys of this kind (the proxy refuses others). */
    closedVendorList: boolean
    /** The empty card's line for a vendor with no key. */
    noKeyText: (vendor: string) => string
    knowledge: KnowledgeItem[]
}

const COMMON_KNOWLEDGE: KnowledgeItem[] = [
    {
        title: 'Tiers and locks',
        text: 'A key serves FREE, PAID or any tier. A key locked to a model runs every request on that model, whatever the agent asked for.',
    },
    {
        title: 'Rotation',
        text: 'Paste the new key and it takes over at once. The old key keeps serving in-flight requests and retires after the grace period.',
    },
]

export const KEY_PAGES: Record<'LLM' | 'EMBEDDING', KeyPage> = {
    LLM: {
        kind: 'LLM',
        title: 'LLM keys',
        icon: ICONS.MODELS,
        shownVendors: Object.values(AIVendor).map(catalogIdFor),
        closedVendorList: false,
        noKeyText: (vendor) => `No key. PAYGO customers get no titles, personas or chat on ${vendor} until one is added.`,
        knowledge: [
            {
                title: 'Who runs on these keys',
                text: 'PAYGO customers and the admin panel’s own jobs. BYOK customers bring their own keys and never touch these. The model catalog refreshes on any active key.',
            },
            ...COMMON_KNOWLEDGE,
        ],
    },
    EMBEDDING: {
        kind: 'EMBEDDING',
        title: 'Embedding keys',
        icon: ICONS.BRAIN,
        // The proxy's EMBEDDING_VENDORS: the only vendors an embedding key may name
        shownVendors: ['voyage', 'openai', 'gemini'],
        closedVendorList: true,
        noKeyText: (vendor) => `No key. PAYGO customers cannot encode with ${vendor} until one is added.`,
        knowledge: [
            {
                title: 'What these keys do',
                text: 'Encode conversations, memories and knowledge for PAYGO customers. A customer’s own embedding key, when they are BYOK, is used instead and never mixed with these.',
            },
            ...COMMON_KNOWLEDGE,
        ],
    },
}

export const TIERS: SystemKeyTier[] = ['FREE', 'PAID', 'ANY']

export const tierLabel = (tier: SystemKeyTier): string => (tier === 'ANY' ? 'Any tier' : tier)

/** Days the replaced key may keep serving, as the rotate form offers them (the proxy allows 0 to 90). */
export const GRACE_DAY_CHOICES = [0, 1, 7, 14, 30, 90]
export const DEFAULT_GRACE_DAYS = 7

export const graceLabel = (days: number): string =>
    days === 0 ? 'Retire at once' : `${days} ${days === 1 ? 'day' : 'days'}`

/** Statuses that still serve traffic or can again; RETIRED keys only keep their history. */
export const isLive = (key: SystemApiKey): boolean => key.status !== 'RETIRED'

/** Whether a key can be replaced by a new one (the proxy's ROTATABLE). */
export const isRotatable = (status: SystemKeyStatus): boolean =>
    status === 'ACTIVE' || status === 'STANDBY' || status === 'INVALID'

export interface StatusView {
    label: string
    kind: StatusPillKind
}

/** The status pill of a key, with the date that matters for it. */
export function statusView(key: SystemApiKey): StatusView {
    switch (key.status) {
        case 'ACTIVE':
            return { label: 'Active', kind: 'ok' }
        case 'STANDBY':
            return { label: 'Standby', kind: 'locked' }
        case 'RETIRING':
            return { label: key.retireAt ? `Retiring · until ${shortDate(key.retireAt)}` : 'Retiring', kind: 'neutral' }
        case 'INVALID':
            return { label: key.invalidAt ? `Invalid · since ${shortDate(key.invalidAt)}` : 'Invalid', kind: 'warn' }
        case 'RETIRED':
            return { label: key.retireAt ? `Retired · ${shortDate(key.retireAt)}` : 'Retired', kind: 'unset' }
        default:
            return { label: String(key.status), kind: 'neutral' }
    }
}

export const ZERO_TOTALS: SystemApiKeyUsageTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    requestCount: 0,
    costUsd: 0,
}

export function addTotals(a: SystemApiKeyUsageTotals, b: SystemApiKeyUsageTotals): SystemApiKeyUsageTotals {
    return {
        inputTokens: a.inputTokens + b.inputTokens,
        outputTokens: a.outputTokens + b.outputTokens,
        cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
        cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
        requestCount: a.requestCount + b.requestCount,
        costUsd: a.costUsd + b.costUsd,
    }
}

/** Input and output tokens, the figure the rows and cards show. */
export const tokensOf = (totals: SystemApiKeyUsageTotals): number => totals.inputTokens + totals.outputTokens

export const sumTotals = (rows: SystemApiKeyUsageTotals[]): SystemApiKeyUsageTotals => rows.reduce(addTotals, ZERO_TOTALS)

export interface VendorKeys {
    vendor: string
    keys: SystemApiKey[]
}

/**
 * Every vendor of the page: the ones with keys, in the list's order, then the page's own vendors
 * that have none yet, so a missing key shows as an empty card.
 */
export function vendorsOf(list: SystemApiKeyListResponse | undefined, page: KeyPage): VendorKeys[] {
    const groups = list?.kinds.find((group) => group.kind === page.kind)?.vendors ?? []
    const withKeys = groups.map((group) => ({ vendor: group.aiVendor, keys: group.keys }))
    const missing = page.shownVendors
        .filter((vendor) => !withKeys.some((group) => group.vendor === vendor))
        .map((vendor) => ({ vendor, keys: [] as SystemApiKey[] }))
    const order = (vendor: string) => {
        const index = page.shownVendors.indexOf(vendor)
        return index < 0 ? page.shownVendors.length : index
    }
    return [...withKeys, ...missing].sort((a, b) => order(a.vendor) - order(b.vendor))
}

/** Every key of [kind] in the list. */
export const keysOf = (list: SystemApiKeyListResponse | undefined, kind: SystemKeyKind): SystemApiKey[] =>
    list?.kinds.find((group) => group.kind === kind)?.vendors.flatMap((group) => group.keys) ?? []

/** What the label field shows before anything is typed: the proxy names the key `<vendor>-<tier>-nn`. */
export const labelHint = (vendor: string, tier: SystemKeyTier): string => `${vendor}-${tier.toLowerCase()}-nn`
