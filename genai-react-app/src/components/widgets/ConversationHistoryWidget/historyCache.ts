import { ConversationSummary, Project, Space } from '../../../models/conversationHistory.models'
import { CustomerCache, createCustomerCache } from '../../../utils/customerListCache'
import { StorageSuffix } from '../../../utils/storageKeys'
import { parseServerDate } from '../../../utils/timeUtils'

export interface HistoryCacheState {
    items: ConversationSummary[]
    pinned: ConversationSummary[]
    lastKey: string | null
    hasMore: boolean
    projects: Project[]
    // Per-project member lists from GET /projects/conversations, keyed by
    // projectId — fetched lazily when a project expands, cached so the next
    // session paints the expanded project instantly
    projectItems: Record<string, ConversationSummary[]>
}

const validate = (parsed: unknown): HistoryCacheState | null => {
    const p = parsed as Partial<HistoryCacheState> | null
    if (!p || !Array.isArray(p.items)) return null
    return {
        items: p.items,
        // Entries written before the Pinned/Projects features lack these arrays
        pinned: Array.isArray(p.pinned) ? p.pinned : [],
        lastKey: p.lastKey ?? null,
        hasMore: !!p.hasMore,
        projects: Array.isArray(p.projects) ? p.projects : [],
        projectItems: p.projectItems && typeof p.projectItems === 'object' && !Array.isArray(p.projectItems)
            ? p.projectItems
            : {},
    }
}

// One list per space, so Chat and Build never paint each other's history
const stores: Record<Space, CustomerCache<HistoryCacheState>> = {
    chat: createCustomerCache(`${StorageSuffix.conversationHistory}_chat`, validate),
    build: createCustomerCache(`${StorageSuffix.conversationHistory}_build`, validate),
}

export function loadHistoryCache(customerId: string | null, space: Space): HistoryCacheState | null {
    return stores[space].load(customerId)
}

export function saveHistoryCache(customerId: string | null, space: Space, next: HistoryCacheState): void {
    stores[space].save(customerId, next)
}

/**
 * Rewrites the cached history of the customer this session is showing, in
 * both spaces. The project mutations in conversationHistoryService call it,
 * so a project renamed or deleted in one place paints right in every list
 * seeded from this cache.
 */
export function patchHistoryCache(updater: (state: HistoryCacheState) => HistoryCacheState): void {
    Object.values(stores).forEach(store => store.patch(updater))
}

/** The cached history with the project's new name everywhere it appears. */
export function withRenamedProject(state: HistoryCacheState, projectId: string, name: string): HistoryCacheState {
    const rename = (c: ConversationSummary) => (c.projectId === projectId ? { ...c, projectName: name } : c)
    return {
        ...state,
        items: state.items.map(rename),
        pinned: state.pinned.map(rename),
        projects: state.projects.map(p => (p.projectId === projectId ? { ...p, name } : p)),
        projectItems: Object.fromEntries(
            Object.entries(state.projectItems).map(([id, list]) => [id, list.map(rename)])
        ),
    }
}

/**
 * The cached history without the project. Its conversations stay and lose
 * the assignment, as the server unassigns them when it deletes the project.
 */
export function withoutProject(state: HistoryCacheState, projectId: string): HistoryCacheState {
    const unassign = (c: ConversationSummary) =>
        c.projectId === projectId ? { ...c, projectId: null, projectName: null } : c
    const projectItems = { ...state.projectItems }
    delete projectItems[projectId]
    return {
        ...state,
        items: state.items.map(unassign),
        pinned: state.pinned.map(unassign),
        projects: state.projects.filter(p => p.projectId !== projectId),
        projectItems,
    }
}

/** A pin (`pinnedAs`: the conversation as pinned) or an unpin (null), and when the server confirmed it. */
export interface PinChange {
    pinnedAs: ConversationSummary | null
    confirmedAt: number | null
}

interface ConversationPins {
    // The conversation as pinned before the first change, or null when it wasn't
    before: ConversationSummary | null
    // Oldest first: a refused change leaves, a confirmed one drops those before it
    changes: PinChange[]
}

// The pinned and project lists are read from indexes the server fills shortly
// after a pin or unpin, so a list requested this soon after one is confirmed
// may miss it
const PIN_INDEX_LAG_MS = 2000

// Pins and unpins made this session, per space and conversation. A list
// requested before the latest of them reached the server's indexes doesn't
// know about it, so that change is laid over the list rather than undone by
// it. Session memory, like the expansion maps below.
const pinChanges: Record<Space, Map<string, ConversationPins>> = { chat: new Map(), build: new Map() }

/** Records a pin or unpin the moment it is made, before the server has it. */
export function recordPinChange(
    space: Space,
    conversationId: string,
    before: ConversationSummary | null,
    pinnedAs: ConversationSummary | null
): PinChange {
    const change: PinChange = { pinnedAs, confirmedAt: null }
    const entry = pinChanges[space].get(conversationId)
    if (entry) entry.changes.push(change)
    else pinChanges[space].set(conversationId, { before, changes: [change] })
    return change
}

/** The server has the change; the ones made before it no longer matter. */
export function confirmPinChange(space: Space, conversationId: string, change: PinChange): void {
    change.confirmedAt = Date.now()
    const entry = pinChanges[space].get(conversationId)
    const at = entry ? entry.changes.indexOf(change) : -1
    if (entry && at > 0) entry.changes.splice(0, at)
}

/**
 * Forgets a change the server refused. When it was the latest one, returns
 * what the conversation is now: the latest change still standing, else what
 * it was before them all (the summary as pinned, or null). Returns undefined
 * when a later change still stands.
 */
export function dropPinChange(
    space: Space,
    conversationId: string,
    change: PinChange
): ConversationSummary | null | undefined {
    const entry = pinChanges[space].get(conversationId)
    const at = entry ? entry.changes.indexOf(change) : -1
    if (!entry || at < 0) return undefined
    entry.changes.splice(at, 1)
    if (at < entry.changes.length) return undefined
    const latest = entry.changes[entry.changes.length - 1]
    if (latest) return latest.pinnedAs
    pinChanges[space].delete(conversationId)
    return entry.before
}

/** Forgets every pin change of a conversation that no longer exists. */
export function forgetPinChanges(space: Space, conversationId: string): void {
    pinChanges[space].delete(conversationId)
}

/**
 * The pin state a list requested at `requestedAt` can't show yet, by
 * conversation: each latest change that is still on its way to the server,
 * or was confirmed after that request or less than PIN_INDEX_LAG_MS before.
 */
export function pinChangesUnseenBy(space: Space, requestedAt: number): Map<string, ConversationSummary | null> {
    const unseen = new Map<string, ConversationSummary | null>()
    pinChanges[space].forEach((entry, conversationId) => {
        const latest = entry.changes[entry.changes.length - 1]
        if (latest.confirmedAt === null || requestedAt < latest.confirmedAt + PIN_INDEX_LAG_MS) {
            unseen.set(conversationId, latest.pinnedAs)
        }
    })
    return unseen
}

const pinnedTime = (c: ConversationSummary) => parseServerDate(c.pinnedAt)?.getTime() ?? 0

/** The pinned list (most recently pinned first) with the conversation pinned as `pinnedAs`, or without it. */
export function withPinState(
    pinned: ConversationSummary[],
    conversationId: string,
    pinnedAs: ConversationSummary | null
): ConversationSummary[] {
    const rest = pinned.filter(c => c.conversationId !== conversationId)
    if (!pinnedAs) return rest
    const at = rest.findIndex(c => pinnedTime(c) <= pinnedTime(pinnedAs))
    return at < 0 ? [...rest, pinnedAs] : [...rest.slice(0, at), pinnedAs, ...rest.slice(at)]
}

/**
 * A fetched pinned list with the pin changes it can't show laid over it. A
 * conversation it lacks is added as `current` (the list on screen) holds it,
 * so title and project patches made since the pin survive.
 */
export function withUnseenPins(
    fetched: ConversationSummary[],
    unseen: Map<string, ConversationSummary | null>,
    current: ConversationSummary[]
): ConversationSummary[] {
    let next = fetched
    unseen.forEach((pinnedAs, conversationId) => {
        if (!!pinnedAs === next.some(c => c.conversationId === conversationId)) return
        next = withPinState(
            next,
            conversationId,
            pinnedAs && (current.find(c => c.conversationId === conversationId) ?? pinnedAs)
        )
    })
    return next
}

/** Fetched project members with the pin changes their list can't show laid over them. */
export function withUnseenPinnedAt(
    fetched: ConversationSummary[],
    unseen: Map<string, ConversationSummary | null>
): ConversationSummary[] {
    if (unseen.size === 0) return fetched
    return fetched.map(c => {
        if (!unseen.has(c.conversationId)) return c
        const pinnedAs = unseen.get(c.conversationId)
        return { ...c, pinnedAt: pinnedAs ? c.pinnedAt || pinnedAs.pinnedAt : undefined }
    })
}

// Session-scoped memory of which project entries are expanded, so the panel
// keeps its shape across sidebar toggles and route changes. Deliberately not
// persisted: a fresh browser session starts from the defaults again.
const expandedProjects = new Map<string, boolean>()

export function getExpandedProject(projectId: string): boolean | undefined {
    return expandedProjects.get(projectId)
}

export function setExpandedProject(projectId: string, expanded: boolean): void {
    expandedProjects.set(projectId, expanded)
}

// Same idea for the panel's own top-level sections (Projects, Pinned,
// Recents): remembers whether the user collapsed one, for the rest of the
// session.
const expandedSections = new Map<string, boolean>()

export function getExpandedSection(sectionId: string): boolean | undefined {
    return expandedSections.get(sectionId)
}

export function setExpandedSection(sectionId: string, expanded: boolean): void {
    expandedSections.set(sectionId, expanded)
}

/** Logout hook / test helper: forget everything, for every customer. */
export function clearHistoryCache(): void {
    Object.values(stores).forEach(store => store.clear())
    Object.values(pinChanges).forEach(changes => changes.clear())
    expandedProjects.clear()
    expandedSections.clear()
}
