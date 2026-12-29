import { HttpMethod } from '../constants/http'
import { endpoints } from '../config/endpoints'
import { fetchWithRetry } from '../utils/apiUtils'
import { errorFrom } from './customerToolsService'
import { startChange } from '../utils/changeOrder'

// Mirrors the coding-preferences contract (genai-proxy-server CodingPreferenceModels.kt).

/** Where a coding preference is saved: a project, a chat, or an agent (for its Try it runs). */
export type CodingScope = 'project' | 'chat' | 'agent'

/** What a coding agent may do there, from least to most. */
export type CodingLevel = 'read' | 'edit' | 'edit_and_run'

export const CODING_LEVELS: CodingLevel[] = ['read', 'edit', 'edit_and_run']

/** An MCP server a preference allows: an MCP connector, or a server that runs on the Mac. */
export interface McpServerRef {
    kind: 'connector' | 'local'
    id: string
}

export interface CodingPreference {
    scope: CodingScope
    id: string
    level: CodingLevel
    setBy: string
    setAt: string
    /** The project's, chat's or agent's name, when it still has one. */
    name?: string | null
    mcpServers: McpServerRef[]
}

export interface ListCodingPreferencesResponse {
    preferences: CodingPreference[]
}

/** Left out, `mcpServers` keeps the servers already allowed. */
export interface SaveCodingPreferenceRequest {
    level: CodingLevel
    mcpServers?: McpServerRef[]
}

/** Every coding preference the account has saved. */
export async function listCodingPreferences(token: string): Promise<ListCodingPreferencesResponse> {
    const response = await fetchWithRetry(endpoints.codingPreferences, {
        method: HttpMethod.GET,
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
    })

    if (!response.ok) {
        throw await errorFrom(response, 'Get coding preferences failed')
    }

    return (await response.json()) as ListCodingPreferencesResponse
}

/** Saves the level, and the servers when given, of one project, chat or agent. */
export async function saveCodingPreference(
    token: string,
    scope: CodingScope,
    id: string,
    payload: SaveCodingPreferenceRequest
): Promise<CodingPreference> {
    const response = await fetchWithRetry(endpoints.codingPreference(scope, id), {
        method: HttpMethod.PUT,
        safeToRepeat: 'setting',
        changes: startChange(`coding:${scope}:${id}`),
        headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
    })

    if (!response.ok) {
        throw await errorFrom(response, 'Save coding preference failed')
    }

    return (await response.json()) as CodingPreference
}

/** Clears one, so the Mac app asks again before the next run there. */
export async function clearCodingPreference(token: string, scope: CodingScope, id: string): Promise<void> {
    const response = await fetchWithRetry(endpoints.codingPreference(scope, id), {
        method: HttpMethod.DELETE,
        changes: startChange(`coding:${scope}:${id}`),
        headers: {
            Authorization: `Bearer ${token}`,
        },
    })

    if (!response.ok) {
        throw await errorFrom(response, 'Clear coding preference failed')
    }
}
