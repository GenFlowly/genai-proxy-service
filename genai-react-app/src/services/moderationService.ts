import { endpoints } from '../config/endpoints'
import { HttpMethod } from '../constants/http'
import { fetchWithRetry } from '../utils/apiUtils'
import { ServerMessage, serverMessageText, serverMessageErrorFrom, serverMessageErrorWith } from '../utils/serverMessage'
import { startChange } from '../utils/changeOrder'
import { endsUnknown, noteUnknownEnd } from '../utils/repeatRule'

export type ReportedEntityType = 'CONVERSATION' | 'INSTRUCTION' | 'PART'

export const REPORT_REASONS = ['SPAM', 'HARASSMENT', 'HATE', 'SEXUAL', 'VIOLENCE', 'ILLEGAL', 'OTHER'] as const
export type ReportReason = typeof REPORT_REASONS[number]

/** The API refuses longer details. */
export const REPORT_DETAILS_MAX_CHARS = 1000

export interface SharedItemOwner {
    /**
     * The owner's id only when the item is shared with the caller directly; a public-link
     * reader gets the item's stand-in (`item:<entityType>:<entityId>`), and blocks by the item.
     */
    ownerCustomerId?: string | null
    ownerUsername?: string | null
    ownerName?: string | null
    canBlock: boolean
    canRemove: boolean
    alreadyReported: boolean
}

/**
 * One block. A block made from an item (a public link, say) has no username, and
 * its customerId, when present, is the item's stand-in (`item:<entityType>:<entityId>`),
 * not the person's id, which the blocker was never shown: it names the item
 * instead, and is lifted by it.
 */
export interface BlockedUser {
    customerId?: string | null
    username?: string | null
    name?: string | null
    blockedAt: string
    entityType?: ReportedEntityType | null
    entityId?: string | null
}

/** A stable key for a block: its customerId (the person's, or the item's stand-in), or the item a block by item was made from. */
export function blockKey(user: BlockedUser): string {
    return user.customerId || `${user.entityType}:${user.entityId}`
}

export type ModerationRefusal = 'CONTENT_BLOCKED' | 'BLOCKED'

/** The server refused to let content reach someone else. Its message is safe to show as is. */
export class ModerationError extends Error {
    constructor(message: string, readonly code: ModerationRefusal) {
        super(message)
        this.name = 'ModerationError'
    }
}

/** The error for a failed share or save: a [ModerationError] when the content rules refused it. */
export async function moderationErrorFrom(response: Response, action: string): Promise<Error> {
    let body: ServerMessage | null = null
    try {
        body = await response.json()
    } catch {
        // No JSON body: an ordinary failure.
    }
    const error = body?.code === 'CONTENT_BLOCKED' || body?.code === 'BLOCKED'
        ? new ModerationError(serverMessageText(body, action), body.code)
        : serverMessageErrorWith(body, response, action)
    return endsUnknown(response) ? noteUnknownEnd(error) : error
}

function authHeaders(token: string): Record<string, string> {
    return { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }
}

export async function getSharedItemOwner(
    token: string,
    entityType: ReportedEntityType,
    entityId: string
): Promise<SharedItemOwner> {
    const query = new URLSearchParams({ entityType, entityId }).toString()
    const response = await fetchWithRetry(`${endpoints.sharedItemOwner}?${query}`, { headers: authHeaders(token) })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Get shared item owner failed')
    return response.json()
}

export async function reportContent(
    token: string,
    report: { entityType: ReportedEntityType; entityId: string; reason: ReportReason; details?: string }
): Promise<void> {
    const response = await fetchWithRetry(endpoints.reports, {
        method: HttpMethod.POST,
        headers: authHeaders(token),
        body: JSON.stringify(report),
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Report failed')
}

export async function getBlockedUsers(token: string): Promise<BlockedUser[]> {
    const response = await fetchWithRetry(endpoints.blocks, { headers: authHeaders(token) })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Get blocked users failed')
    return response.json()
}

/** One name for the block and the unblock of the same person, or of an item's owner by the item's stand-in. */
const blockOf = (customerId: string) => `block:${customerId}`
const standInOf = (entityType: ReportedEntityType, entityId: string) => `item:${entityType}:${entityId}`

export async function blockUser(token: string, customerId: string): Promise<void> {
    const response = await fetchWithRetry(endpoints.blocks, {
        method: HttpMethod.POST,
        safeToRepeat: 'block',
        changes: startChange(blockOf(customerId)),
        headers: authHeaders(token),
        body: JSON.stringify({ targetCustomerId: customerId }),
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Block failed')
}

/** Blocks the owner of an item the caller can see; the server finds who that is. [owner] is their id where it is known. */
export async function blockSharedItemOwner(token: string, entityType: ReportedEntityType, entityId: string, owner?: string | null): Promise<void> {
    const response = await fetchWithRetry(endpoints.blocks, {
        method: HttpMethod.POST,
        changes: startChange(...[standInOf(entityType, entityId), ...(owner ? [owner] : [])].map(blockOf)),
        headers: authHeaders(token),
        body: JSON.stringify({ entityType, entityId }),
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Block failed')
}

/** Lifts a block made from an item, by the item. */
export async function unblockSharedItemOwner(token: string, entityType: ReportedEntityType, entityId: string): Promise<void> {
    const query = new URLSearchParams({ entityType, entityId })
    const response = await fetchWithRetry(`${endpoints.blocks}?${query}`, {
        method: HttpMethod.DELETE,
        safeToRepeat: 'block',
        changes: startChange(blockOf(standInOf(entityType, entityId))),
        headers: authHeaders(token),
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Unblock failed')
}

/** Lifts either kind of block. */
export async function unblock(token: string, user: BlockedUser): Promise<void> {
    if (user.customerId) return unblockUser(token, user.customerId)
    if (user.entityType && user.entityId) return unblockSharedItemOwner(token, user.entityType, user.entityId)
    throw new Error('Unblock failed')
}

export async function unblockUser(token: string, customerId: string): Promise<void> {
    const response = await fetchWithRetry(`${endpoints.blocks}/${encodeURIComponent(customerId)}`, {
        method: HttpMethod.DELETE,
        safeToRepeat: 'block',
        changes: startChange(blockOf(customerId)),
        headers: authHeaders(token),
    })
    if (!response.ok) throw await serverMessageErrorFrom(response, 'Unblock failed')
}
