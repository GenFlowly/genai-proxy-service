import type { LogoutOptions } from '@auth0/auth0-react'

/** The BroadcastChannel the tabs of this origin tell each other on that one of them signed out. */
export const SIGN_OUT_CHANNEL = 'sign_out'

/**
 * The localStorage key a browser without BroadcastChannel tells the other tabs through instead: set and
 * removed at once, so nothing stays behind and only the storage event the other tabs get carries it.
 */
export const SIGN_OUT_STORAGE_KEY = 'signed_out'

/** The whole message: it names no account and carries no token. */
export const SIGN_OUT_MESSAGE = { type: 'signed-out' } as const

export interface SignOutChannel {
    /** Tells every other tab of this app that this one signed out. */
    announce(): void
    close(): void
}

/**
 * Each tab keeps its own Auth0 tokens in memory, so a sign-out in one tab reaches the others only when it
 * tells them: [onSignOutElsewhere] runs when another tab of this origin announces one. A tab never hears
 * its own announcement.
 */
export function openSignOutChannel(onSignOutElsewhere: () => void): SignOutChannel {
    let channel: BroadcastChannel | null = null
    try {
        if (typeof BroadcastChannel === 'function') channel = new BroadcastChannel(SIGN_OUT_CHANNEL)
    } catch {
        channel = null
    }
    if (channel) {
        channel.onmessage = (event: MessageEvent) => {
            if (event.data?.type === SIGN_OUT_MESSAGE.type) onSignOutElsewhere()
        }
    }
    const onStorage = (event: StorageEvent) => {
        if (event.key === SIGN_OUT_STORAGE_KEY && event.newValue) onSignOutElsewhere()
    }
    window.addEventListener('storage', onStorage)

    return {
        announce() {
            if (channel) {
                try {
                    channel.postMessage(SIGN_OUT_MESSAGE)
                    return
                } catch {
                    // A closed or broken channel: the storage event still reaches the other tabs
                }
            }
            try {
                localStorage.setItem(SIGN_OUT_STORAGE_KEY, String(Date.now()))
                localStorage.removeItem(SIGN_OUT_STORAGE_KEY)
            } catch {
                // No storage: there is no other tab to tell
            }
        },
        close() {
            window.removeEventListener('storage', onStorage)
            channel?.close()
        },
    }
}

/** The part of the Auth0 SDK a tab's sign-out uses. */
export interface Auth0Session {
    revokeRefreshToken?: () => Promise<void>
    logout: (options?: LogoutOptions) => Promise<void>
}

/**
 * Ends this tab's Auth0 session. Auth0's logout ends the session a new tab would sign in from silently and
 * the SDK forgets its tokens, but the refresh token stays valid at Auth0 until it is revoked: the revocation
 * is sent first, from the SDK's own store, and is not waited on, so a slow or refused one never holds the
 * sign-out up.
 */
export async function endAuth0Session(auth0: Auth0Session, options: LogoutOptions): Promise<void> {
    try {
        auth0.revokeRefreshToken?.().catch(error => console.warn('Auth0 did not revoke the refresh token', error))
    } catch (error) {
        console.warn('Auth0 did not revoke the refresh token', error)
    }
    // The revocation reads the token and sends it within this task; the logout after it erases the token.
    await new Promise(resolve => setTimeout(resolve, 0))
    await auth0.logout(options)
}
