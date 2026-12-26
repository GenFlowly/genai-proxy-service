import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { clearEtagCache } from '../api/client'
import {
    endAuth0Session,
    leaveEndedSession,
    openSignOutChannel,
    pendingSignOut,
    recordSignIn,
    SignOutChannel,
} from '../config/signOut'

interface SignOutApi {
    /** Ends the session in this tab and every other tab of the panel. */
    signOut: () => void
    /** True once this tab is ending its session: it shows nothing of the account and calls no API. */
    signingOut: boolean
}

const SignOutContext = createContext<SignOutApi | null>(null)

/**
 * Each tab holds its own Auth0 tokens in memory, so Sign out in one tab tells the others, and every tab
 * forgets the responses it remembered, revokes its refresh token and goes through Auth0's logout, which
 * ends the session a tab opened later would sign in from. A tab that slept through it (the back-forward
 * cache, a frozen background tab) does the same when it wakes, unless a session began after the sign-out:
 * it then leaves its own without ending that one. A tab that is signed out only forgets.
 */
export function SignOutProvider({ children }: { children: ReactNode }) {
    const { logout, revokeRefreshToken, isLoading, isAuthenticated } = useAuth0()
    const [signingOut, setSigningOut] = useState(false)
    const signingOutRef = useRef(false)
    const channelRef = useRef<SignOutChannel | null>(null)
    // The earliest this tab's session can date from: a sign-out recorded before it is not this session's.
    const sessionSinceRef = useRef(Date.now())
    const handledSignOutAtRef = useRef(0)

    const stopUsingSession = useCallback(() => {
        signingOutRef.current = true
        setSigningOut(true)
        clearEtagCache()
    }, [])

    const endSessionHere = useCallback(() => {
        stopUsingSession()
        endAuth0Session({ revokeRefreshToken, logout }, { logoutParams: { returnTo: window.location.origin } })
            .catch((error) => console.error('Auth0 could not sign this tab out', error))
    }, [stopUsingSession, logout, revokeRefreshToken])

    const signOut = useCallback(() => {
        if (signingOutRef.current) return
        channelRef.current?.announce()
        endSessionHere()
    }, [endSessionHere])

    const onMaybeSignedOut = useRef<() => void>(() => {})
    onMaybeSignedOut.current = () => {
        if (signingOutRef.current) return
        const pending = pendingSignOut(sessionSinceRef.current, handledSignOutAtRef.current)
        if (!pending) return
        handledSignOutAtRef.current = pending.at
        if (!isLoading && !isAuthenticated) {
            clearEtagCache()
            return
        }
        if (pending.signedInAgain) {
            stopUsingSession()
            leaveEndedSession({ revokeRefreshToken }, window.location.origin)
                .catch((error) => console.error('This tab could not leave the session that ended', error))
            return
        }
        endSessionHere()
    }

    useEffect(() => {
        if (isAuthenticated) recordSignIn(sessionSinceRef.current)
    }, [isAuthenticated])

    useEffect(() => {
        const channel = openSignOutChannel(() => onMaybeSignedOut.current())
        channelRef.current = channel
        return () => {
            channel.close()
            if (channelRef.current === channel) channelRef.current = null
        }
    }, [])

    const value = useMemo(() => ({ signOut, signingOut }), [signOut, signingOut])
    return <SignOutContext.Provider value={value}>{children}</SignOutContext.Provider>
}

function useSignOutApi(): SignOutApi {
    const api = useContext(SignOutContext)
    if (!api) throw new Error('useSignOut must be used within a SignOutProvider')
    return api
}

/** Sign out, for the account menus. Rendering outside a SignOutProvider is fine; signing out there is a bug. */
export function useSignOut(): () => void {
    const api = useContext(SignOutContext)
    return useCallback(() => {
        if (!api) throw new Error('useSignOut must be used within a SignOutProvider')
        api.signOut()
    }, [api])
}

/** Whether this tab is ending its session. */
export function useSigningOut(): boolean {
    return useSignOutApi().signingOut
}
