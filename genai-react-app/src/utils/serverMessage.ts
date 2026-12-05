import i18n from '../i18n'

/**
 * A message the server wrote for a person: its English text (`error`), the
 * code the app translates it by, the code's params, and `detail` — text the
 * server didn't write (a vendor's or an exception's), shown after it as is.
 */
export interface ServerMessage {
    error?: string | null
    code?: string | null
    params?: Record<string, string> | null
    detail?: string | null
}

/**
 * The text to show for a server message: the app's own wording of its code
 * (`serverMessages.<CODE>` in translation.json) with the params filled in and
 * the detail after it, or the server's English when this app doesn't know the
 * code. `fallback` covers a response with neither.
 */
export function serverMessageText(message: ServerMessage | null | undefined, fallback = ''): string {
    const key = message?.code ? `serverMessages.${message.code}` : undefined
    if (key && i18n.exists(key)) {
        const text = i18n.t(key, message?.params ?? {})
        return message?.detail ? `${text}: ${message.detail}` : text
    }
    return message?.error || fallback
}

/** The server message in a failed response's JSON body, if it has one. */
export async function serverMessageOf(response: Response): Promise<ServerMessage | null> {
    try {
        const body = await response.clone().json()
        return body && typeof body === 'object' ? (body as ServerMessage) : null
    } catch {
        // Not every failure carries a JSON body (gateways, older servers).
        return null
    }
}
