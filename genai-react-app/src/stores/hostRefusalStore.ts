import { isOfLeftAccount } from '../utils/accountFetch'
import type { ServerMessage } from '../utils/serverMessage'

/**
 * The codes a host (the Mac app's facade) refuses a call with: the account is needed, the cloud
 * can't be reached, the route has no handler on this Mac, the engine is still starting, the engine
 * stopped with a change it may have done, the call was made for an account that isn't in use any
 * more, or a change went out and its answer never came (fetchWithRetry says this one in a browser
 * too). None of them changes within the seconds a retry waits, so they go back to the caller at once.
 */
export const HOST_REFUSAL_CODES: readonly string[] = ['OFFLINE', 'LOGIN_REQUIRED', 'NOT_IMPLEMENTED_LOCALLY', 'ENGINE_STARTING', 'ENGINE_STOPPED', 'ACCOUNT_CHANGED', 'ANSWER_LOST']

/** The app's own words for a change that failed once its account had left the page: no host answers with them. */
export const LEFT_CHANGE_NOT_DONE = 'LEFT_CHANGE_NOT_DONE'
export const LEFT_CHANGE_UNKNOWN = 'LEFT_CHANGE_UNKNOWN'

/** What says what became of a change. A read has nothing to tell, and is asked again by what is on the page. */
const OUTCOME_CODES: readonly string[] = ['ENGINE_STOPPED', 'ACCOUNT_CHANGED', 'ANSWER_LOST', LEFT_CHANGE_NOT_DONE, LEFT_CHANGE_UNKNOWN]

export function saysOutcome(code: string | null | undefined): boolean {
    return !!code && OUTCOME_CODES.includes(code)
}

/**
 * Whether [error] is a failed change that the notice has told the person about, also one whose account has left the
 * page: another toast for it would say something else, or the same twice.
 */
export function noticeSaid(error: unknown): boolean {
    return isOfLeftAccount(error) || saysOutcome((error as { code?: string } | null)?.code)
}

export function isHostRefusal(message: ServerMessage | null | undefined): boolean {
    return !!message?.code && HOST_REFUSAL_CODES.includes(message.code)
}

export interface HostRefusal {
    code: string
    params: Record<string, string> | null
}

/** What the person is still to be told, oldest first. */
let untold: HostRefusal[] = []
const listeners = new Set<() => void>()

function note(refusal: HostRefusal): void {
    untold.push(refusal)
    listeners.forEach(listener => listener())
}

export function subscribeHostRefusal(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
}

/** Hands over what the person is still to be told. Each refusal is handed over once: nobody hears it again, on whichever screen. */
export function takeHostRefusals(): HostRefusal[] {
    const taken = untold
    untold = []
    return taken
}

/** The newest refusal that nobody was told of. */
export function getHostRefusal(): HostRefusal | null {
    return untold[untold.length - 1] ?? null
}

/** Remembers [message] when it is a host refusal; returns whether it was one. */
export function recordHostRefusal(message: ServerMessage | null | undefined): boolean {
    if (!message?.code || !isHostRefusal(message)) return false
    note({ code: message.code, params: message.params ?? null })
    return true
}

/** Tells whoever is on the page by now that a change made before its account left it failed. It names nothing of it, nor whose it was. */
export function recordLeftChange(mayBeDone: boolean): void {
    note({ code: mayBeDone ? LEFT_CHANGE_UNKNOWN : LEFT_CHANGE_NOT_DONE, params: null })
}

export function clearHostRefusal(): void {
    untold = []
}
