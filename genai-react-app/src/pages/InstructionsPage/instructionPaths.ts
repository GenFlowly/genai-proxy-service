import { customerKey, StorageSuffix } from '../../utils/storageKeys'

export const INSTRUCTIONS_PATH = '/instructions'
export const NEW_INSTRUCTION_PATH = '/instructions/new'
export const PARTS_PATH = '/instructions/parts'
export const LIBRARY_PATH = '/instructions/parts/library'

/** An instruction's sheet plus [suffix] (`/history`, `/usage`) and query. */
export function instructionPath(instructionId: string, suffix = '', extra: Record<string, string> = {}): string {
    const search = new URLSearchParams(extra).toString()
    return `${INSTRUCTIONS_PATH}/${encodeURIComponent(instructionId)}${suffix}${search ? `?${search}` : ''}`
}

/** A part's own page, plus [suffix] (`/history`). */
export const partPath = (partId: string, suffix = ''): string => `${PARTS_PATH}/${encodeURIComponent(partId)}${suffix}`

export const NEW_PART_PATH = `${PARTS_PATH}/new`

/** The Parts card's Shared with me row. */
export const SHARED_PARTS_PATH = `${PARTS_PATH}?scope=shared`

/** The instruction /instructions opens on next time, per customer. */
export function rememberInstruction(customerId: string | null | undefined, instructionId: string): void {
    if (!customerId) return
    try {
        localStorage.setItem(customerKey(customerId, StorageSuffix.lastInstruction), instructionId)
    } catch {
        // Best-effort: /instructions opens the newest instead
    }
}

export function lastInstruction(customerId: string | null | undefined): string | null {
    if (!customerId) return null
    try {
        return localStorage.getItem(customerKey(customerId, StorageSuffix.lastInstruction))
    } catch {
        return null
    }
}
