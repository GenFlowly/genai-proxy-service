import type { HelperDeleteResult, HelperDraft, HelperUsage, LibraryHelper } from '@genflowly/component-library'
import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import { fetchWithRetry } from '../utils/apiUtils'
import { serverMessageText } from '../utils/serverMessage'

const headers = (token: string) => ({
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
})

/** The server's error message, or the status when the body has none. */
async function errorOf(response: Response, what: string): Promise<Error> {
    const body = await response.json().catch(() => null)
    return new Error(serverMessageText(body, `${what} failed: ${response.status} ${response.statusText}`))
}

/** The account's helper library: built-ins first, then its own, each with the agents that use it. */
export async function listHelpers(token: string): Promise<LibraryHelper[]> {
    const response = await fetchWithRetry(endpoints.helpers, { method: HttpMethod.GET, headers: headers(token) })
    if (!response.ok) throw await errorOf(response, 'Loading helpers')
    const body = (await response.json()) as { helpers: LibraryHelper[] }
    return body.helpers
}

/** Creates a helper (no id) or updates one; rejects with the server's message (400, 403, 404). */
export async function saveHelper(token: string, draft: HelperDraft, helperId?: string): Promise<LibraryHelper> {
    const response = await fetchWithRetry(helperId ? endpoints.helper(helperId) : endpoints.helpers, {
        method: helperId ? HttpMethod.PUT : HttpMethod.POST,
        headers: headers(token),
        body: JSON.stringify(draft),
        retries: 0,
    })
    if (!response.ok) throw await errorOf(response, 'Saving the helper')
    return (await response.json()) as LibraryHelper
}

/** Deletes a helper; one an agent still uses comes back with those agents (409) and stays. */
export async function deleteHelper(token: string, helperId: string): Promise<HelperDeleteResult> {
    const response = await fetchWithRetry(endpoints.helper(helperId), {
        method: HttpMethod.DELETE,
        headers: headers(token),
        retries: 0,
    })
    if (response.status === 409) {
        const body = (await response.json()) as { usedBy: HelperUsage[] }
        return { deleted: false, usedBy: body.usedBy }
    }
    if (!response.ok) throw await errorOf(response, 'Deleting the helper')
    return { deleted: true }
}
