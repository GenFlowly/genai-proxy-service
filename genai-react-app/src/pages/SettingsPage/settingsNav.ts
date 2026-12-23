import { ICONS } from '../../constants/icons'

/** One settings page: its route segment, label, and the id its frame looks it up by. */
export interface SettingsNavPage {
    /** Unique across sections, e.g. 'usage-vector-db' vs 'byok-vector-db'. */
    id: string
    /** Route segment under its section. */
    key: string
    labelKey: string
    path: string
}

export interface SettingsNavSection {
    key: string
    labelKey: string
    icon: string
    path: string
    pages?: SettingsNavPage[]
}

const page = (section: string, key: string, labelKey: string, id = key): SettingsNavPage => ({
    id,
    key,
    labelKey,
    path: `/settings/${section}/${key}`,
})

/**
 * The Settings menu: grouped sections, each with its pages. The Mac app's
 * section is listed only in the Mac app. Support and the privacy policy live
 * only in the phone menu's footer card.
 */
export const SETTINGS_SECTIONS: SettingsNavSection[] = [
    {
        key: 'profile',
        labelKey: 'settingsPage.nav.profile',
        icon: ICONS.USER_CIRCLE,
        path: '/settings/profile',
        pages: [
            page('profile', 'account', 'settingsPage.nav.account'),
            page('profile', 'privacy', 'settingsPage.nav.privacy'),
            page('profile', 'blocked', 'settingsPage.nav.blockedUsers'),
            page('profile', 'delete', 'settingsPage.nav.deleteData'),
        ],
    },
    {
        key: 'byok',
        labelKey: 'settingsPage.nav.byok',
        icon: ICONS.MODELS,
        path: '/settings/byok',
        pages: [
            page('byok', 'llm-keys', 'settingsPage.nav.llmKeys'),
            page('byok', 'embedding-keys', 'settingsPage.nav.embeddingKeys'),
            page('byok', 'vector-db', 'settingsPage.nav.vectorDb', 'byok-vector-db'),
            page('byok', 'web-search', 'settingsPage.nav.webSearchKey', 'byok-web-search'),
        ],
    },
    {
        key: 'defaults',
        labelKey: 'settingsPage.nav.defaults',
        icon: ICONS.PROMPT_ICON,
        path: '/settings/defaults',
        pages: [
            page('defaults', 'agents', 'settingsPage.nav.agents'),
            page('defaults', 'memory', 'settingsPage.nav.memory'),
            page('defaults', 'context', 'settingsPage.nav.context'),
            page('defaults', 'search-index', 'settingsPage.nav.searchIndex'),
            page('defaults', 'embedding-models', 'settingsPage.nav.embeddingModels', 'defaults-embedding-models'),
        ],
    },
    {
        key: 'connectors',
        labelKey: 'settingsPage.nav.connectors',
        icon: ICONS.LINK,
        path: '/settings/connectors',
        pages: [
            page('connectors', 'connectors', 'settingsPage.nav.connectors'),
            page('connectors', 'tools', 'settingsPage.nav.tools'),
        ],
    },
    {
        key: 'usage',
        labelKey: 'settingsPage.nav.usage',
        icon: ICONS.TOKENS,
        path: '/settings/usage',
        pages: [
            page('usage', 'llm-models', 'settingsPage.nav.usageLlm'),
            page('usage', 'embedding-models', 'settingsPage.nav.usageEmbedding', 'usage-embedding-models'),
            page('usage', 'vector-db', 'settingsPage.nav.usageVectorDb', 'usage-vector-db'),
            page('usage', 'web-search', 'settingsPage.nav.usageWebSearch', 'usage-web-search'),
        ],
    },
    {
        key: 'developer',
        labelKey: 'settingsPage.nav.developer',
        icon: ICONS.EDIT,
        path: '/settings/developer',
    },
    {
        key: 'mac-app',
        labelKey: 'settingsPage.nav.macApp',
        icon: ICONS.LAPTOP,
        path: '/settings/mac-app',
        pages: [
            page('mac-app', 'coding', 'settingsPage.nav.codingPermissions'),
            page('mac-app', 'folders', 'settingsPage.nav.macFolders'),
            page('mac-app', 'agent-data', 'settingsPage.nav.macAgentData'),
            page('mac-app', 'conversations', 'settingsPage.nav.macConversations'),
            page('mac-app', 'search', 'settingsPage.nav.macSearch', 'mac-search'),
            page('mac-app', 'account', 'settingsPage.nav.macAccount', 'mac-account'),
        ],
    },
]

/** Where Settings opens, and where a page the customer can't see sends them. */
export const SETTINGS_HOME = '/settings/profile/account'

/** The BYOK pages: a PAYGO customer runs on the platform's providers and adds no keys. */
const BYOK_SECTION = 'byok'

/** The Mac app's pages: what it keeps on the Mac, so only the Mac app can show them. */
const MAC_APP_SECTION = 'mac-app'

/** The menu a customer sees: without the BYOK pages for PAYGO, and with the Mac app's only in the Mac app. */
export function settingsSectionsFor(paygo: boolean, mac: boolean): SettingsNavSection[] {
    return SETTINGS_SECTIONS.filter(section =>
        !(paygo && section.key === BYOK_SECTION) && (mac || section.key !== MAC_APP_SECTION))
}

const isUnder = (pathname: string, base: string) => pathname === base || pathname.startsWith(`${base}/`)

/** Whether [pathname] is one of the BYOK pages. */
export function isByokPath(pathname: string): boolean {
    return isUnder(pathname, `/settings/${BYOK_SECTION}`)
}

/** The section and page a route belongs to, for titles and breadcrumbs. */
export function findSettingsLocation(pathname: string): { section?: SettingsNavSection; page?: SettingsNavPage } {
    const section = SETTINGS_SECTIONS.find(s => isUnder(pathname, s.path))
    const found = section?.pages?.find(p => isUnder(pathname, p.path))
    return { section, page: found }
}

/** A page by its id, with its section. */
export function findSettingsPage(id: string): { section: SettingsNavSection; page?: SettingsNavPage } | undefined {
    for (const section of SETTINGS_SECTIONS) {
        if (!section.pages && section.key === id) return { section }
        const found = section.pages?.find(p => p.id === id)
        if (found) return { section, page: found }
    }
    return undefined
}
