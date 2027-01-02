/**
 * Which failed calls may be sent again (UA-851), for fetchWithRetry. A read always. A change only when the server did
 * nothing of it, or when it is one of [SAFE_CHANGES]: a repeat of any other can make a second item or pay for a
 * second reply.
 */

/**
 * The changes that may be sent again after any failure, each checked on the server: made twice, they leave what once
 * leaves. Never one that makes an item, runs a model or starts something, nor a deletion whose second answer is
 * "not found": the person would read that it failed.
 */
export const SAFE_CHANGES = [
    /** Changes nothing: a POST only for its body (a spec as text, a check, a look at a connector). */
    'check',
    /** Reads the account of the token's person, or makes the only one. */
    'sign-in',
    /** Sets one value: a consent, the models, an agent for a request type, a coding preference. */
    'setting',
    /** Replaces or removes the one key, or connection, of its provider. */
    'provider-key',
    'mac-revoked',
    'pin',
    'read-mark',
    'chat-project',
    'project-name',
    /** Gives access. Taking it away isn't here: a second try can be refused. */
    'share',
    /** Blocks or unblocks a person. Blocking the owner of an item isn't here: the item is out of reach by then. */
    'block',
    /** Names the revision it replaces: the server refuses the second one. */
    'draft-save',
    'stop-reply',
    /** An upload address nobody has used yet, and the same bytes to the same address. */
    'file-upload',
    /** A message with a generationId of its own: our server answers a repeat with the first one's reply. */
    'turn',
] as const

export type SafeChange = (typeof SAFE_CHANGES)[number]

/**
 * The codes that say the server did nothing of the call. RATE_LIMITED is answered before the call is read, SERVER_BUSY
 * before the work starts. A starting engine
 * (ENGINE_STARTING) has done nothing either; fetchWithRetry waits for it as long as it asks.
 */
const NOTHING_DONE_CODES: readonly string[] = ['RATE_LIMITED', 'SERVER_BUSY']

export function isRead(method: string | undefined): boolean {
    return !method || ['GET', 'HEAD'].includes(method.toUpperCase())
}

/**
 * What became of a change that failed: the server did nothing of it, it says itself what is wrong, or nobody knows.
 * [status] is null when no answer came. A 500 is an unexpected failure at any point of the work, whatever its code; a
 * 502, 503 or 504 with no code is a gateway's, whose server may still be at work.
 */
export function outcomeOf(status: number | null, code?: string | null): 'nothing-done' | 'said' | 'unknown' {
    if (status === null) return 'unknown'
    if (code && NOTHING_DONE_CODES.includes(code)) return 'nothing-done'
    return status === 500 || (status > 500 && !code) ? 'unknown' : 'said'
}

const unknownEnds = new WeakSet<object>()

/** Notes that an earlier try of the change that [failure] ends may have been done. [failure] is an answer, or the error made of it. */
export function noteUnknownEnd<T extends object>(failure: T): T {
    unknownEnds.add(failure)
    return failure
}

/** Whether a change that failed with [failure] may have been done by an earlier try: that one's end is unknown. */
export function endsUnknown(failure: unknown): boolean {
    return typeof failure === 'object' && failure !== null && unknownEnds.has(failure)
}

/** Whether a call to [url] needs the network. The Mac app answers its page's calls itself, on a scheme of its own. */
export function needsNetwork(url: string): boolean {
    return /^https?:/i.test(url)
}

/** Whether a call to [url] can't leave the device now: the browser has no network. */
export function cannotLeave(url: string): boolean {
    return needsNetwork(url) && typeof navigator !== 'undefined' && navigator.onLine === false
}
