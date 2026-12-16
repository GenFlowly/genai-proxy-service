import { useCallback } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { clearEtagCache } from '../api/client'

/** Ends the Auth0 session and returns to the sign-in page, forgetting every cached response first. */
export function useSignOut(): () => void {
    const { logout } = useAuth0()
    return useCallback(() => {
        clearEtagCache()
        void logout({ logoutParams: { returnTo: window.location.origin } })
    }, [logout])
}
