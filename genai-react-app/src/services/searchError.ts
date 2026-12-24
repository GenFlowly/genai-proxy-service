import { ServerMessage, ServerMessageError, serverMessageErrorWith, serverMessageOf } from '../utils/serverMessage'

export type SearchErrorCode = 'SEARCH_NOT_CONFIGURED' | 'SEARCH_UNAVAILABLE'
export type SearchSetupReason = 'VECTOR_DB_NOT_CONFIGURED' | 'EMBEDDING_KEY_MISSING'

/**
 * A search the API couldn't run. When notConfigured, retrying won't help
 * until the customer adds the setting named by reason. Its message is the
 * server message's text; `code` is any code the server sent, a host's
 * refusal among them.
 */
export class SearchError extends ServerMessageError {
    constructor(
        message: string,
        status: number,
        code?: SearchErrorCode | string,
        readonly reason?: SearchSetupReason,
        params?: Record<string, string>
    ) {
        super(message, status, code, params)
        this.name = 'SearchError'
    }

    get notConfigured(): boolean {
        return this.code === 'SEARCH_NOT_CONFIGURED'
    }
}

export async function searchErrorFrom(response: Response, label: string): Promise<SearchError> {
    const body = (await serverMessageOf(response)) as (ServerMessage & { reason?: SearchSetupReason }) | null
    const { message, code, params } = serverMessageErrorWith(body, response, label)
    return new SearchError(message, response.status, code, body?.reason, params)
}

export function isSearchNotConfigured(error: unknown): error is SearchError {
    return error instanceof SearchError && error.notConfigured
}

/** The Settings page where the missing setting is added. */
export function searchSetupPath(reason?: SearchSetupReason): string {
    return reason === 'EMBEDDING_KEY_MISSING' ? '/settings/byok/embedding-keys' : '/settings/byok/vector-db'
}

/** Translation key for the "search isn't set up" message. */
export function searchSetupMessageKey(reason?: SearchSetupReason): string {
    return reason === 'EMBEDDING_KEY_MISSING'
        ? 'common.search.notSetUpEmbeddingKey'
        : 'common.search.notSetUpVectorDb'
}
