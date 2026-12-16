import { ICONS } from '../constants/icons'

/** Where a row's count comes from; see useNavCounts. */
export type NavCountSource = 'openReports' | 'agents' | 'instructions' | 'defaultActions' | 'vendors'

export interface NavRow {
    key: string
    label: string
    icon: string
    /**
     * The page the row opens. A row without one has no page yet and is not shown; the task that
     * builds its page sets this and the row appears.
     */
    path?: string
    /** Other paths that belong to this row's page (detail pages, editors, old URLs). */
    alsoMatches?: string[]
    count?: NavCountSource
    /** The breadcrumb, when it isn't the card title then the row label. */
    crumbs?: string[]
}

export interface NavCard {
    key: string
    title: string
    icon: string
    rows: NavRow[]
}

/** The sidebar and the phone menu: four cards of rows, in the order the design shows them. */
export const NAV_CARDS: NavCard[] = [
    {
        key: 'admin',
        title: 'Admin',
        icon: ICONS.FOLDER,
        rows: [
            { key: 'overview', label: 'Overview', icon: ICONS.VALID, path: '/overview', crumbs: ['Overview'] },
            { key: 'customers', label: 'Customers', icon: ICONS.USER_CIRCLE, path: '/customers', crumbs: ['Customers'] },
            { key: 'reports', label: 'Reports', icon: ICONS.CHAT_BUBBLE, path: '/reports', count: 'openReports', crumbs: ['Reports'] },
            { key: 'maintenance', label: 'Maintenance', icon: ICONS.REFRESH, path: '/maintenance', crumbs: ['Maintenance'] },
        ],
    },
    {
        key: 'system-api-keys',
        title: 'System API keys',
        icon: ICONS.LOGIN,
        rows: [
            { key: 'keys-llm', label: 'LLM', icon: ICONS.MODELS, path: '/system-api-keys' },
            { key: 'keys-embeddings', label: 'Embeddings', icon: ICONS.BRAIN, path: '/system-api-keys/embeddings' },
            { key: 'keys-vector-db', label: 'Vector DB', icon: ICONS.SAVE, path: '/system-api-keys/vector-db' },
            { key: 'keys-connectors', label: 'Connectors', icon: ICONS.LINK },
        ],
    },
    {
        key: 'providers',
        title: 'Providers',
        icon: ICONS.TAG,
        rows: [
            { key: 'vendor-allowlist', label: 'Vendor allowlist', icon: ICONS.TAG, path: '/vendor-allowlist', count: 'vendors' },
            { key: 'usage-rate-card', label: 'Usage rate card', icon: ICONS.TOKENS, path: '/usage-rate-card', crumbs: ['Usage rate card'] },
        ],
    },
    {
        key: 'agents',
        title: 'Agents',
        icon: ICONS.STEPS,
        rows: [
            { key: 'agents', label: 'Agents', icon: ICONS.GIT_FORK, path: '/default-agents', count: 'agents' },
            { key: 'instructions', label: 'Instructions', icon: ICONS.DOCUMENT_TEXT, path: '/instructions', count: 'instructions', crumbs: ['Instructions'] },
            { key: 'default-actions', label: 'Default actions', icon: ICONS.LINK, path: '/mappings', alsoMatches: ['/default-agents/mappings'], count: 'defaultActions' },
        ],
    },
]

/** The cards with only the rows whose page exists; a card with none of them is left out. */
export function visibleNavCards(cards: NavCard[] = NAV_CARDS): NavCard[] {
    return cards
        .map((card) => ({ ...card, rows: card.rows.filter((row) => row.path != null) }))
        .filter((card) => card.rows.length > 0)
}

/** [cards] narrowed to the rows whose label matches [query] (any card keeps its matches). */
export function searchNavCards(cards: NavCard[], query: string): NavCard[] {
    const q = query.trim().toLowerCase()
    if (!q) return cards
    return cards
        .map((card) => ({
            ...card,
            rows: card.title.toLowerCase().includes(q)
                ? card.rows
                : card.rows.filter((row) => row.label.toLowerCase().includes(q)),
        }))
        .filter((card) => card.rows.length > 0)
}

function under(pathname: string, path: string): boolean {
    return pathname === path || pathname.startsWith(`${path}/`)
}

export interface NavLocation {
    card: NavCard
    row: NavRow
}

/**
 * The visible row a URL belongs to: its own path or one of its alsoMatches, the longest match
 * winning, so /mappings and /default-agents/mappings land on Default actions, not Agents.
 */
export function findNavLocation(pathname: string, cards: NavCard[] = visibleNavCards()): NavLocation | null {
    let best: (NavLocation & { length: number }) | null = null
    for (const card of cards) {
        for (const row of card.rows) {
            for (const path of [row.path, ...(row.alsoMatches ?? [])]) {
                if (path && under(pathname, path) && (!best || path.length > best.length)) {
                    best = { card, row, length: path.length }
                }
            }
        }
    }
    return best ? { card: best.card, row: best.row } : null
}

/** The breadcrumb labels of a row: its own, else the card title then the row label. */
export function rowCrumbs(location: NavLocation): string[] {
    return location.row.crumbs ?? [location.card.title, location.row.label]
}

/** Where the panel opens, and where an unknown URL lands. */
export const HOME_PATH = '/overview'
