import { InstructionResponse } from '../models/instruction.models'
import { contentStorage } from '../utils/contentStorage'
import { customerKey, StorageSuffix } from '../utils/storageKeys'

/**
 * Module-level store for the customer's instructions, the latest version of
 * each. Lives outside React state so MUTATION SERVICES write it on success
 * (instructionService create/delete), making every surface — including ones
 * that never knew about the list, like the agent editor's "Convert to
 * instruction" — update it without ad-hoc mirroring at call sites. Older
 * versions come from the versioning history.
 *
 * Persisted per customer at `${customerId}_instructions` in the tab's content
 * storage (utils/contentStorage.ts) with the cache version the list was
 * fetched at, for the stale-while-revalidate paint on a reload and the
 * version-gated refresh (useInstructionsList).
 */

const EMPTY: InstructionResponse[] = []

/** The cache version a list was fetched at; null when it wasn't gated. */
export type InstructionsVersion = string | null

interface Persisted {
    version: InstructionsVersion
    instructions: InstructionResponse[]
}

let activeCustomerId: string | null = null
let instructions: InstructionResponse[] = EMPTY
let listVersion: InstructionsVersion = null
let hasFullList = false
const listeners = new Set<() => void>()

function emit(): void {
    listeners.forEach(listener => listener())
}

function persist(): void {
    if (!activeCustomerId) return
    try {
        const stored: Persisted = { version: listVersion, instructions }
        contentStorage()?.setItem(customerKey(activeCustomerId, StorageSuffix.instructions), JSON.stringify(stored))
    } catch {
        // Best-effort — next session refills from /onboard
    }
}

/** The newest version of each instruction, in the order the list first names them. */
function latestOnly(list: InstructionResponse[]): InstructionResponse[] {
    const byId = new Map<string, InstructionResponse>()
    for (const item of list) {
        const existing = byId.get(item.id)
        if (!existing || item.version > existing.version) byId.set(item.id, item)
    }
    if (byId.size === list.length) return list
    const seen = new Set<string>()
    return list.flatMap(item => {
        if (seen.has(item.id)) return []
        seen.add(item.id)
        return [byId.get(item.id)!]
    })
}

export function subscribeInstructions(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
}

export function getInstructions(): InstructionResponse[] {
    return instructions
}

/** The customer whose list is held, and the cache version it was fetched at. */
export function getInstructionsStamp(): { customerId: string | null; version: InstructionsVersion } {
    return { customerId: activeCustomerId, version: listVersion }
}

/** Switch the active customer and paint their cached copy (null = logout). */
export function setInstructionsCustomer(customerId: string | null): void {
    if (customerId === activeCustomerId) return
    activeCustomerId = customerId
    instructions = EMPTY
    listVersion = null
    hasFullList = false
    if (customerId) {
        try {
            const raw = contentStorage()?.getItem(customerKey(customerId, StorageSuffix.instructions))
            if (raw) {
                const parsed = JSON.parse(raw) as Persisted | InstructionResponse[]
                if (Array.isArray(parsed)) instructions = latestOnly(parsed)
                else if (parsed && Array.isArray(parsed.instructions)) {
                    instructions = latestOnly(parsed.instructions)
                    listVersion = parsed.version ?? null
                }
            }
        } catch {
            // Corrupt cache — start empty; /onboard refills
        }
    }
    // A stamped copy came from the list route: /onboard's list, without its counts, mustn't replace it.
    hasFullList = listVersion != null
    emit()
}

function write(customerId: string | null, next: InstructionResponse[]): void {
    if (customerId) activeCustomerId = customerId
    instructions = latestOnly(next)
    persist()
    emit()
}

/**
 * Full replace from the list route, with the usage counts and drafts only it
 * carries. `version` stamps the list with the cache version it was fetched
 * at; left out, the stamp stays (a fresher list is still good for it).
 */
export function replaceInstructions(customerId: string | null, next: InstructionResponse[], version?: InstructionsVersion): void {
    hasFullList = true
    if (version !== undefined) listVersion = version
    write(customerId, next)
}

/**
 * The list from /onboard, or one fetched with no session. /onboard can land
 * before or after the list route and lacks its counts, so once the list has
 * landed this mustn't overwrite it.
 */
export function seedInstructions(customerId: string | null, next: InstructionResponse[]): void {
    if (customerId && customerId !== activeCustomerId) hasFullList = false
    if (hasFullList) return
    // Not the list route's: the next cache version check fetches it.
    listVersion = null
    write(customerId, next)
}

/**
 * Upsert an instruction — the write-through for creates, commits and new
 * drafts. A newer (or the same) version replaces the instruction's entry,
 * keeping what only the list knows (its usage); a new instruction goes first.
 */
export function upsertInstruction(instruction: InstructionResponse): void {
    const index = instructions.findIndex(item => item.id === instruction.id)
    if (index !== -1) {
        const existing = instructions[index]
        if (instruction.version < existing.version) return
        const next = [...instructions]
        next[index] = {
            ...instruction,
            usageCount: instruction.usageCount ?? existing.usageCount,
            lastUsedAt: instruction.lastUsedAt ?? existing.lastUsedAt,
            draft: instruction.draft !== undefined ? instruction.draft : existing.draft,
        }
        instructions = next
    } else {
        instructions = [instruction, ...instructions]
    }
    persist()
    emit()
}

/** Drop a deleted instruction. */
export function removeInstruction(instructionId: string): void {
    const next = instructions.filter(item => item.id !== instructionId)
    if (next.length === instructions.length) return
    instructions = next
    persist()
    emit()
}
