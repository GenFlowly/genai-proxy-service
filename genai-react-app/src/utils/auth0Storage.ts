/** What auth0-spa-js writes to localStorage when it keeps the session there: its token cache and its key list, and sign-in transactions. */
const AUTH0_KEY_PREFIXES = ['@@auth0spajs@@', 'a0.spajs.txs']

/** The session-check hint cookie lasts this long unless a build sets another number of days. */
export const DEFAULT_SESSION_CHECK_DAYS = 30

/**
 * Removes the tokens, refresh token included, an older version left in localStorage when the SDK
 * kept the session there. A build that still keeps its tokens there ('localstorage') keeps them.
 */
export function forgetStoredTokens(cacheLocation: 'memory' | 'localstorage'): void {
    if (cacheLocation !== 'memory') return
    try {
        Object.keys(localStorage)
            .filter(key => AUTH0_KEY_PREFIXES.some(prefix => key.startsWith(prefix)))
            .forEach(key => localStorage.removeItem(key))
    } catch {
        // No storage: nothing was left there
    }
}

/** A positive whole number of days from a setting, else [DEFAULT_SESSION_CHECK_DAYS]. */
export function sessionCheckDays(value: string | undefined): number {
    const days = Number(value)
    return Number.isInteger(days) && days > 0 ? days : DEFAULT_SESSION_CHECK_DAYS
}
