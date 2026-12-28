import type { LogoutOptions } from '@auth0/auth0-react'

/** The BroadcastChannel the tabs of this origin tell each other on that one of them signed out. */
export const SIGN_OUT_CHANNEL = 'sign_out'

/**
 * When a tab of this origin last signed out, in ms since the epoch: a time, nothing of the account. It
 * stays in localStorage, so a tab that slept through the sign-out (the back-forward cache, a frozen
 * background tab) finds it when it wakes, and writing it is what tells a browser without BroadcastChannel.
 */
export const SIGNED_OUT_AT_KEY = 'signed_out_at'

/** When the newest session a tab of this origin holds began, in ms since the epoch. */
export const SIGNED_IN_AT_KEY = 'signed_in_at'

/** The localStorage keys a sign-out keeps when it clears the device's storage: they say when, never who. */
export const SIGN_OUT_KEYS: readonly string[] = [SIGNED_OUT_AT_KEY, SIGNED_IN_AT_KEY]

/** The whole message: it names no account and carries no token. */
export const SIGN_OUT_MESSAGE = { type: 'signed-out' } as const

function timeOf(value: string | null): number | null {
    const time = Number(value)
    return Number.isFinite(time) && time > 0 ? time : null
}

function readTime(key: string): number | null {
    try {
        return timeOf(localStorage.getItem(key))
    } catch {
        return null
    }
}

function writeTime(key: string, time: number): void {
    try {
        localStorage.setItem(key, String(time))
    } catch {
        // No storage: there is no other tab to tell
    }
}

/** Notes that this tab holds a session that began at [since], unless a newer one is noted already. A time later than now is a clock's that was wrong. */
export function recordSignIn(since: number): void {
    const noted = readTime(SIGNED_IN_AT_KEY)
    if (noted === null || noted < since || noted > Date.now()) writeTime(SIGNED_IN_AT_KEY, since)
}

function forgetTime(key: string): void {
    try {
        localStorage.removeItem(key)
    } catch {
        // No storage: nothing was kept
    }
}

export interface PendingSignOut {
    /** When the other tab signed out. */
    at: number
    /** A session began after it: Auth0's logout would end that one too. */
    signedInAgain: boolean
}

/**
 * The sign-out another tab recorded that this tab has yet to act on: one no earlier than [since], when
 * this tab's session began, and not [handled], the last one it acted on. One this tab was [told] of happened
 * while it was open, whatever the clock said. A time later than now is a clock's that was wrong: it would end
 * each new session until the clock passes it, so it is forgotten.
 */
export function pendingSignOut(since: number, handled: number, told = false): PendingSignOut | null {
    const at = readTime(SIGNED_OUT_AT_KEY)
    if (at === null || at === handled) return null
    const now = Date.now()
    if (!told && at > now && since <= now) {
        forgetTime(SIGNED_OUT_AT_KEY)
        return null
    }
    if (!told && at < since) return null
    const signedIn = readTime(SIGNED_IN_AT_KEY)
    return { at, signedInAgain: signedIn !== null && signedIn > at }
}

export interface SignOutChannel {
    /** Records this tab's sign-out and tells every other tab of this app. */
    announce(): void
    close(): void
}

/**
 * Each tab keeps its own Auth0 tokens in memory, so a sign-out in one tab reaches the others only when it
 * tells them. [onMaybeSignedOut] runs whenever another tab of this origin may have signed out: its message,
 * its storage write, and this tab coming back from the back-forward cache or into view, which a tab that
 * slept would otherwise never hear of. pendingSignOut says whether one did; [told] is true when another tab
 * said so. A tab never hears its own.
 */
export function openSignOutChannel(onMaybeSignedOut: (told: boolean) => void): SignOutChannel {
    // The sign-out this tab knows of. Its time again is no news: a tab put it back after clearing the storage,
    // or a message came before the write it is about, whose storage event follows.
    let known = readTime(SIGNED_OUT_AT_KEY)
    const tell = (at: number | null) => {
        if (at === null || at === known) return
        known = at
        onMaybeSignedOut(true)
    }
    let channel: BroadcastChannel | null = null
    try {
        if (typeof BroadcastChannel === 'function') channel = new BroadcastChannel(SIGN_OUT_CHANNEL)
    } catch {
        channel = null
    }
    if (channel) {
        channel.onmessage = (event: MessageEvent) => {
            if (event.data?.type === SIGN_OUT_MESSAGE.type) tell(readTime(SIGNED_OUT_AT_KEY))
        }
    }
    const onStorage = (event: StorageEvent) => {
        if (event.key === SIGNED_OUT_AT_KEY) tell(timeOf(event.newValue))
    }
    const onPageShow = (event: PageTransitionEvent) => {
        if (event.persisted) onMaybeSignedOut(false)
    }
    const onVisibilityChange = () => {
        if (document.visibilityState === 'visible') onMaybeSignedOut(false)
    }
    window.addEventListener('storage', onStorage)
    window.addEventListener('pageshow', onPageShow)
    document.addEventListener('visibilitychange', onVisibilityChange)

    return {
        announce() {
            writeTime(SIGNED_OUT_AT_KEY, Date.now())
            try {
                channel?.postMessage(SIGN_OUT_MESSAGE)
            } catch {
                // A closed or broken channel: the storage event still reaches the other tabs
            }
        },
        close() {
            window.removeEventListener('storage', onStorage)
            window.removeEventListener('pageshow', onPageShow)
            document.removeEventListener('visibilitychange', onVisibilityChange)
            channel?.close()
        },
    }
}

/** The part of the Auth0 SDK a tab's sign-out uses. */
export interface Auth0Session {
    revokeRefreshToken?: () => Promise<void>
    logout: (options?: LogoutOptions) => Promise<void>
}

/** Asks Auth0 to revoke the tab's refresh token, from the SDK's own store, without waiting on the answer. */
async function revokeQuietly(auth0: Pick<Auth0Session, 'revokeRefreshToken'>): Promise<void> {
    try {
        auth0.revokeRefreshToken?.().catch(error => console.warn('Auth0 did not revoke the refresh token', error))
    } catch (error) {
        console.warn('Auth0 did not revoke the refresh token', error)
    }
    // The revocation reads the token and sends it within this task; what comes next erases the token.
    await new Promise(resolve => setTimeout(resolve, 0))
}

/**
 * Ends this tab's Auth0 session. Auth0's logout ends the session a new tab would sign in from silently and
 * the SDK forgets its tokens, but the refresh token stays valid at Auth0 until it is revoked: the revocation
 * is sent first and is not waited on, so a slow or refused one never holds the sign-out up.
 */
export async function endAuth0Session(auth0: Auth0Session, options: LogoutOptions): Promise<void> {
    await revokeQuietly(auth0)
    await auth0.logout(options)
}

/**
 * Leaves a session that ended in another tab when someone has signed in again since: revokes this tab's
 * refresh token and opens [url] afresh, which takes the tab's tokens away with the page and joins whatever
 * session the browser holds now. Auth0's logout would end that newer session.
 */
export async function leaveEndedSession(
    auth0: Pick<Auth0Session, 'revokeRefreshToken'>,
    url: string,
    open: (url: string) => void = target => window.location.assign(target),
): Promise<void> {
    await revokeQuietly(auth0)
    open(url)
}

/** In this tab's sessionStorage: somebody else signed in here, which the page it opens next says. It names nobody. */
export const TAKEN_OVER_KEY = 'tab_taken_over'

/**
 * Leaves the page of a person whose session ended and whose tab Auth0 has given somebody else's tokens, from
 * the session the browser holds by now. Nothing is revoked or signed out: the tokens are that person's. The
 * page opened afresh is theirs from the start, so it has nobody to leave again.
 */
export function leaveTakenOverTab(url: string, open: (url: string) => void = target => window.location.assign(target)): void {
    window.addEventListener('pagehide', () => {
        try {
            sessionStorage.clear()
            sessionStorage.setItem(TAKEN_OVER_KEY, '1')
        } catch {
            // No storage: nothing was kept in the tab, and the page opened next can't say why
        }
    }, { once: true })
    open(url)
}

/** Whether this page was opened in place of another person's; true once. */
export function wasTakenOver(): boolean {
    try {
        const taken = sessionStorage.getItem(TAKEN_OVER_KEY) !== null
        if (taken) sessionStorage.removeItem(TAKEN_OVER_KEY)
        return taken
    } catch {
        return false
    }
}
