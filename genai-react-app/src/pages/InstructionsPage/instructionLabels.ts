import type { TFunction } from 'i18next'
import { parseServerDate } from '@genflowly/component-library'
import type { PartBoxLabels, PartPickerLabels } from '@genflowly/component-library'
import { Agent } from '../../models/agents.models'
import { InstructionResponse, InstructionUsageResponse } from '../../models/instruction.models'
import { SearchUserResponse } from '../../models/user.models'
import { formatServerDateOnly } from '../../utils/timeUtils'

export type InstructionRole = 'OWNER' | 'EDIT' | 'VIEW'

/** A part box's words: its row, its menu and a new part's fields. */
export function partBoxLabels(t: TFunction): Partial<PartBoxLabels> {
    return {
        part: t('instructionsPage.partBox.part'),
        yours: t('instructionsPage.partBox.yours'),
        // A part the reader can't see comes without its creator's name.
        byCreator: name => t('instructionsPage.partBox.byCreator', { name: name || t('moderation.theOwner') }),
        shared: t('instructionsPage.partBox.shared'),
        public: t('instructionsPage.partBox.public'),
        notShared: t('instructionsPage.partBox.notShared'),
        noLongerAvailable: t('instructionsPage.partBox.noLongerAvailable'),
        actions: t('instructionsPage.partBox.actions'),
        updateToLatest: t('instructionsPage.partBox.updateToLatest'),
        openPart: t('instructionsPage.partBox.openPart'),
        removePart: t('instructionsPage.partBox.removePart'),
        pinnedTo: version => t('instructionsPage.partBox.pinnedTo', { version }),
        name: t('instructionsPage.partBox.name'),
        namePlaceholder: t('instructionsPage.partBox.namePlaceholder'),
        text: t('instructionsPage.partBox.text'),
        textPlaceholder: t('instructionsPage.partBox.textPlaceholder'),
    }
}

/** The part picker's words: its search, its three groups and New part. */
export function partPickerLabels(t: TFunction): Partial<PartPickerLabels> {
    return {
        searchPlaceholder: t('instructionsPage.picker.searchPlaceholder'),
        mine: t('instructionsPage.picker.mine'),
        shared: t('instructionsPage.picker.shared'),
        library: t('instructionsPage.picker.library'),
        emptyMine: t('instructionsPage.picker.emptyMine'),
        emptyShared: t('instructionsPage.picker.emptyShared'),
        emptyLibrary: t('instructionsPage.picker.emptyLibrary'),
        noMatches: t('instructionsPage.picker.noMatches'),
        browseLibrary: t('instructionsPage.picker.browseLibrary'),
        newPart: t('instructionsPage.picker.newPart'),
        newPartNamed: name => t('instructionsPage.picker.newPartNamed', { name }),
        byCreator: name => t('instructionsPage.partBox.byCreator', { name }),
    }
}

/** How many of the customer's agents run each instruction. */
export function agentCountsByInstruction(agents: readonly Agent[] | undefined): Map<string, number> {
    const counts = new Map<string, number>()
    for (const agent of agents ?? []) {
        const used = new Set<string>()
        for (const node of agent.nodes ?? []) {
            try {
                const id = (JSON.parse(node.config || '{}') as { instruction_id?: unknown }).instruction_id
                if (typeof id === 'string' && id) used.add(id)
            } catch {
                // A step without a readable config names no instruction.
            }
        }
        used.forEach(id => counts.set(id, (counts.get(id) ?? 0) + 1))
    }
    return counts
}

/** A sidebar row's second word: "draft", "44 chats", "2 agents" or "v3". */
export function rowDetail(t: TFunction, instruction: InstructionResponse, agentCount: number): string {
    if (instruction.version === 0) return t('instructionsPage.row.draft')
    if ((instruction.usageCount ?? 0) > 0) return t('instructionsPage.row.chats', { count: instruction.usageCount ?? 0 })
    if (agentCount > 0) return t('instructionsPage.row.agents', { count: agentCount })
    return t('instructionsPage.row.version', { version: instruction.version })
}

const time = (value: string | null | undefined): number => (value ? parseServerDate(value)?.getTime() ?? 0 : 0)

/** Drafts not yet committed first, then the most recently used, then the newest. */
export function sortedForSidebar(list: readonly InstructionResponse[]): InstructionResponse[] {
    const rank = (item: InstructionResponse) => (item.version === 0 ? 0 : (item.usageCount ?? 0) > 0 ? 1 : 2)
    const recency = (item: InstructionResponse) =>
        item.version === 0 ? time(item.draft?.updatedAt) : Math.max(time(item.lastUsedAt), 0)
    return [...list].sort((a, b) =>
        rank(a) - rank(b)
        || recency(b) - recency(a)
        || time(b.createdAt) - time(a.createdAt))
}

/** Who can use it, in a few words. [shares] is undefined while it is being read, and null when it couldn't be. */
export function sharingSummary(t: TFunction, role: InstructionRole, shares: readonly SearchUserResponse[] | null | undefined): string {
    if (role === 'VIEW') return t('instructionsPage.sharing.sharedWithYouView')
    if (role === 'EDIT') return t('instructionsPage.sharing.sharedWithYouEdit')
    if (shares === null) return t('common.shareModal.loadFailed')
    if (!shares) return t('instructionsPage.loading')
    const people = shares.filter(user => user.customerId !== 'PUBLIC')
    if (people.length < shares.length) return t('instructionsPage.sharing.everyone')
    if (people.length === 0) return t('instructionsPage.sharing.onlyYou')
    return t('instructionsPage.sharing.youAndOthers', { count: people.length })
}

export function usageSummary(t: TFunction, usage: InstructionUsageResponse | undefined): string {
    if (!usage || usage.usageCount === 0 || !usage.lastUsedAt) return t('instructionsPage.usage.never')
    return t('instructionsPage.usage.summary', { count: usage.usageCount, date: formatServerDateOnly(usage.lastUsedAt) })
}

// A commit this recent reads "just now" rather than today's date.
const JUST_NOW_MS = 60_000

/** When a version was committed: "just now", or its date. */
export function committedWhen(t: TFunction, createdAt: string | null | undefined, now = Date.now()): string {
    if (!createdAt) return ''
    const at = time(createdAt)
    if (at && now - at < JUST_NOW_MS) return t('instructionsPage.dock.justNow')
    return formatServerDateOnly(createdAt)
}

/** A version row's date in a narrow card: "just now", "Nov 30" this year, else "Nov 30, 2025". */
export function shortWhen(t: TFunction, createdAt: string | null | undefined, now = new Date()): string {
    if (!createdAt) return ''
    const date = parseServerDate(createdAt)
    if (!date) return ''
    if (now.getTime() - date.getTime() < JUST_NOW_MS) return t('instructionsPage.dock.justNow')
    return date.toLocaleDateString(undefined, date.getFullYear() === now.getFullYear()
        ? { month: 'short', day: 'numeric' }
        : { month: 'short', day: 'numeric', year: 'numeric' })
}
