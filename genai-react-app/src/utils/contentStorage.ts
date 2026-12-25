import { StorageSuffix } from './storageKeys'

/**
 * Where the account's own content is cached for a fast paint: memories, instructions, the
 * system prompt, conversation titles and projects, the profile, agents, request agents and
 * embedding models. It lives in this tab's sessionStorage, which ends with the tab, so none of
 * it stays on the device for the next person; localStorage keeps device preferences and ids
 * only (utils/storageKeys.ts). Null when the browser offers no storage.
 */
export function contentStorage(): Storage | null {
    try {
        return window.sessionStorage
    } catch {
        return null
    }
}

/** The per-customer key suffixes whose values are the account's content. */
export const CONTENT_SUFFIXES: readonly string[] = [
    StorageSuffix.instructions,
    StorageSuffix.profile,
    StorageSuffix.systemPrompt,
    `${StorageSuffix.conversationHistory}_chat`,
    `${StorageSuffix.conversationHistory}_build`,
    StorageSuffix.memories,
    StorageSuffix.recentInstructions,
    StorageSuffix.requestAgents,
    StorageSuffix.customerAgents,
    StorageSuffix.embeddingModels,
]

/** A key that holds the account's content: one of [CONTENT_SUFFIXES], or a prompt draft older versions kept. */
export function isContentKey(key: string): boolean {
    return CONTENT_SUFFIXES.some(suffix => key.endsWith(`_${suffix}`))
        || key.includes(`_${StorageSuffix.promptEditorContentPrefix}`)
}

/** Removes the account content earlier versions of the app left in localStorage. */
export function forgetDeviceContent(): void {
    try {
        Object.keys(localStorage).filter(isContentKey).forEach(key => localStorage.removeItem(key))
    } catch {
        // No storage: nothing was left there
    }
}
