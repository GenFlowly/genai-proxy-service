import type { ActivityEvent } from '@genflowly/component-library'
import { parseServerDate } from '@genflowly/component-library'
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
        const text = i18n.t(key, localParams(message?.params))
        return message?.detail ? `${text}: ${message.detail}` : text
    }
    return message?.error || fallback
}

/**
 * The message code a refused Mac app bridge call carries, when it does: Electron relays the
 * main process's error as "Error invoking remote method '…': Error: PARTITION_BUSY", the code
 * last. Null for an error without one.
 */
export function bridgeErrorCode(error: unknown): string | null {
    const text = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
    const match = /([A-Z][A-Z0-9_]{2,})\s*$/.exec(text.trim())
    return match ? match[1] : null
}

/** The code's params, where the refusal carries them as JSON before it: `Error: {"keys":"Jira"} ATTACH_KEYS_UNREADABLE`. */
function bridgeErrorParams(error: unknown): Record<string, string> | null {
    const match = /(\{.*\})\s+[A-Z][A-Z0-9_]{2,}\s*$/s.exec(error instanceof Error ? error.message : '')
    try {
        return match ? JSON.parse(match[1]) as Record<string, string> : null
    } catch {
        return null
    }
}

/** The toast for a Mac app refusal: the app's wording of the code it carries, else `fallback`. */
export function bridgeErrorText(error: unknown, fallback: string): string {
    const code = bridgeErrorCode(error)
    return code && i18n.exists(`serverMessages.${code}`) ? serverMessageText({ code, params: bridgeErrorParams(error) }, fallback) : fallback
}

/**
 * The text for a key's save or status: the app's wording of the code the
 * server sent (a rejected key, a provider that couldn't be reached, a key
 * that can't embed), else the key's status. The server never sends the
 * provider's own words for a customer's key, and none are shown.
 */
export function keyStatusText(status: { code?: string | null; params?: Record<string, string> | null; status: string }): string {
    return serverMessageText({ code: status.code, params: status.params }, status.status)
}

/** Params that carry a UTC instant (ISO-8601), shown in the person's local time. */
const INSTANT_PARAMS = ['resetsAt', 'replacedAt']

/** Params that name a feature by its code (`llm-steps`), shown by the app's name for it. */
const FEATURE_PARAMS = ['feature']

function localParams(params: Record<string, string> | null | undefined): Record<string, string> {
    if (!params) return {}
    let local = params
    for (const name of INSTANT_PARAMS) {
        const value = params[name]
        if (value) local = { ...local, [name]: localTime(value) }
    }
    for (const name of FEATURE_PARAMS) {
        const value = params[name]
        if (value) local = { ...local, [name]: featureName(value) }
    }
    return local
}

/** The app's name for a feature code (`serverMessageParams.feature.<code>` in translation.json), or the code itself. */
export function featureName(code: string): string {
    const key = `serverMessageParams.feature.${code}`
    return i18n.exists(key) ? i18n.t(key) : code
}

/**
 * A UTC instant in the device's time zone and locale: the time alone when it
 * falls on today's local date ("4:00 PM"), else the date and time
 * ("Jan 1, 4:00 PM"). Unparseable input comes back as is.
 */
export function localTime(value: string, now: Date = new Date()): string {
    const date = parseServerDate(value)
    if (!date) return value
    const sameDay = date.getFullYear() === now.getFullYear()
        && date.getMonth() === now.getMonth()
        && date.getDate() === now.getDate()
    return date.toLocaleString(undefined, sameDay
        ? { hour: 'numeric', minute: '2-digit' }
        : { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
}

/** An issue the server found in an agent or a spec: `message` is its English, `code` and `params` name it. */
export interface ServerIssue {
    message: string
    code?: string | null
    params?: Record<string, string> | null
}

/** The issue with its message in the app's wording. */
export function translatedIssue<T extends ServerIssue>(issue: T): T {
    return {
        ...issue,
        message: serverMessageText({ error: issue.message, code: issue.code, params: issue.params }, issue.message),
    }
}

/** The code, params and detail a failed step or branch of the activity log carries next to its `error`. */
interface ActivityErrorCode {
    error_code?: string | null
    error_params?: Record<string, string> | null
    error_detail?: string | null
}

/** The codes a step about the run itself (activity.schema.run_notice) names its `name` and `summary` by. */
interface ActivityNoticeCode {
    name_code?: string | null
    summary_code?: string | null
}

/**
 * The activity event in the app's wording: a failed step's or branch's `error` by its code, and a
 * run notice's `name` and `summary` by theirs.
 */
export function translatedActivity(event: ActivityEvent): ActivityEvent {
    if (event.type !== 'step.start' && event.type !== 'step.end' && event.type !== 'step.branch') return event
    let out = event
    const { name_code: nameCode, summary_code: summaryCode } = event as ActivityNoticeCode
    if (nameCode && 'name' in out) out = { ...out, name: serverMessageText({ error: out.name, code: nameCode }) }
    if (summaryCode && out.type === 'step.end') out = { ...out, summary: serverMessageText({ error: out.summary, code: summaryCode }) }
    if (out.type === 'step.start') return out
    const { error_code: code, error_params: params, error_detail: detail } = out as ActivityErrorCode
    if (!code) return out
    return { ...out, error: serverMessageText({ error: out.error, code, params, detail }) }
}

/** A refused request: the text to show for it, the HTTP status, and the server's code and params. */
export class ServerMessageError extends Error {
    constructor(message: string, readonly status: number, readonly code?: string, readonly params?: Record<string, string>) {
        super(message)
        this.name = 'ServerMessageError'
    }
}

/** The error for a failed response: its server message's text, else `fallback` with the status. */
export async function serverMessageErrorFrom(response: Response, fallback: string): Promise<ServerMessageError> {
    return serverMessageErrorWith(await serverMessageOf(response), response, fallback)
}

/** [serverMessageErrorFrom] for a response whose body was already read: `body` is what it held. */
export function serverMessageErrorWith(
    body: ServerMessage | null | undefined,
    response: Pick<Response, 'status' | 'statusText'>,
    fallback: string,
): ServerMessageError {
    const message = body && typeof body === 'object' ? body : null
    return new ServerMessageError(
        serverMessageText(message, `${fallback}: ${response.status} ${response.statusText}`),
        response.status,
        typeof message?.code === 'string' ? message.code : undefined,
        message?.params ?? undefined,
    )
}

/** The server message in a failed response's JSON body, if it has one. */
export async function serverMessageOf(response: Response): Promise<ServerMessage | null> {
    try {
        const body = await (typeof response.clone === 'function' ? response.clone() : response).json()
        return body && typeof body === 'object' ? (body as ServerMessage) : null
    } catch {
        // Not every failure carries a JSON body (gateways, older servers).
        return null
    }
}
