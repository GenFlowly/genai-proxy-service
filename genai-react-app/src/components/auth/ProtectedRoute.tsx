import React, { useEffect } from 'react'
import { useAuth } from '../../context/AuthContext'

interface ProtectedRouteProps {
    children: React.ReactElement
}

/** A page for a signed-in person: the session (Auth0's, or the host's identity) is enough to show it. */
export const ProtectedRoute: React.FC<ProtectedRouteProps> = ({ children }) => {
    const { isSessionAuthenticated: isAuthenticated, isLoading, loginWithRedirect } = useAuth()

    useEffect(() => {
        if (!isLoading && !isAuthenticated) {
            loginWithRedirect({
                appState: { returnTo: window.location.pathname }
            })
        }
    }, [isLoading, isAuthenticated, loginWithRedirect])

    if (isLoading) {
        return <div data-testid="protected-route-loading">Loading...</div> // Or a nice spinner
    }

    if (!isAuthenticated) {
        return null // Will redirect via effect
    }

    return children
}
