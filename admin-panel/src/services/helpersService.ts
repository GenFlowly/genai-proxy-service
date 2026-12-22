import type { HelperDeleteResult, HelperDraft, HelperUsage, LibraryHelper } from '@genflowly/component-library'
import { endpoints } from '../config/endpoints'
import { ApiError, apiFetch } from '../api/client'

/**
 * The helper library an agent's steps call: for a System agent ([system]) the built-ins then
 * System's own, through the admin API; for one of the admin account's agents, the account's.
 * Each helper lists the agents that use it.
 */
export async function listHelpers(system: boolean): Promise<LibraryHelper[]> {
    const { helpers } = await apiFetch<{ helpers: LibraryHelper[] }>(endpoints.helpers(system))
    return helpers
}

/** Creates a helper (no id) or updates one; rejects with the server's message (400, 403, 404). */
export function saveHelper(system: boolean, draft: HelperDraft, helperId?: string): Promise<LibraryHelper> {
    return helperId
        ? apiFetch<LibraryHelper>(endpoints.helper(helperId, system), { method: 'PUT', body: draft })
        : apiFetch<LibraryHelper>(endpoints.helpers(system), { method: 'POST', body: draft })
}

/** Deletes a helper; one an agent still uses comes back with those agents (409) and stays. */
export async function deleteHelper(system: boolean, helperId: string): Promise<HelperDeleteResult> {
    try {
        await apiFetch(endpoints.helper(helperId, system), { method: 'DELETE' })
        return { deleted: true }
    } catch (e) {
        const usedBy = e instanceof ApiError && e.status === 409 ? (e.body as { usedBy?: HelperUsage[] } | undefined)?.usedBy : undefined
        if (usedBy) return { deleted: false, usedBy }
        throw e
    }
}
