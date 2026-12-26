import { ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useAuth0, User } from '@auth0/auth0-react'
import { QueryClientProvider, useQueryClient } from '@tanstack/react-query'
import { setAccessTokenSource } from './api/client'
import { createQueryClient } from './api/queryClient'
import { onboardCustomer } from './services/onboardService'
import AdminShell from './shell/AdminShell'
import { ConfirmProvider } from './shell/ConfirmContext'
import { SignOutProvider, useSigningOut } from './shell/SignOutContext'
import { ToastProvider, useToast } from './shell/ToastContext'
import AdminRoutes from './AdminRoutes'
import SignInPage from './pages/SignInPage'
import styles from './App.module.css'

/** The account this browser last onboarded; a returning admin's pages need not wait for onboarding. */
const ONBOARDED_STORAGE_KEY = 'adminOnboardedSub'

function onboardedBefore(sub: string | undefined): boolean {
    try {
        return !!sub && localStorage.getItem(ONBOARDED_STORAGE_KEY) === sub
    } catch {
        return false
    }
}

function rememberOnboarded(sub: string | undefined): void {
    if (!sub) return
    try {
        localStorage.setItem(ONBOARDED_STORAGE_KEY, sub)
    } catch {
        // Storage can be refused; the next load then waits for onboarding again.
    }
}

/**
 * The admin allowlist matches the profile's email, so an account needs a profile before any
 * admin endpoint accepts it. The first sign-in in a browser waits for onboarding; later ones
 * onboard alongside the page's own reads and re-run any read that failed before it finished.
 */
function useOnboarding(user: User): boolean {
    const queryClient = useQueryClient()
    const { showError } = useToast()
    const [known] = useState(() => onboardedBefore(user.sub))
    const [ready, setReady] = useState(known)
    const started = useRef(false)

    useEffect(() => {
        if (started.current) return
        started.current = true
        onboardCustomer(user)
            .then(() => {
                rememberOnboarded(user.sub)
                if (known) void queryClient.refetchQueries({ predicate: (query) => query.state.status === 'error' })
            })
            .catch((error) => showError(error, 'Account sync failed — some actions may not work.'))
            .finally(() => setReady(true))
    }, [user, known, queryClient, showError])

    return ready
}

function SignedIn({ user }: { user: User }) {
    const ready = useOnboarding(user)
    if (!ready) return <div className={styles.centered}>Preparing your account…</div>
    return (
        <AdminShell>
            <AdminRoutes />
        </AdminShell>
    )
}

/** The query client, reporting every failed read through the error toast. */
function ApiProvider({ children }: { children: ReactNode }) {
    const { showError } = useToast()
    const showErrorRef = useRef(showError)
    showErrorRef.current = showError
    const [queryClient] = useState(() => createQueryClient((error) => showErrorRef.current(error)))
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
}

export default function App() {
    return (
        <SignOutProvider>
            <Panel />
        </SignOutProvider>
    )
}

function Panel() {
    const { isAuthenticated, isLoading, error, loginWithRedirect, logout, user, getAccessTokenSilently } = useAuth0()
    const signingOut = useSigningOut()

    // Before any page's first read, which children start in their effects. A tab ending its session has
    // no token source, so a call still on its way is refused.
    useLayoutEffect(() => {
        if (signingOut) return
        setAccessTokenSource(() => getAccessTokenSilently())
        return () => setAccessTokenSource(null)
    }, [getAccessTokenSilently, signingOut])

    if (signingOut) {
        return <div className={styles.centered} data-testid="signing-out">Signing out…</div>
    }

    if (isLoading) {
        return <div className={styles.centered}>Loading…</div>
    }

    if (error) {
        return (
            <SignInPage
                error={error.message}
                onSignIn={() => {
                    // Drop any stale Auth0 transaction/cache before retrying
                    Object.keys(localStorage)
                        .filter((k) => k.startsWith('a0.spajs') || k.startsWith('@@auth0'))
                        .forEach((k) => localStorage.removeItem(k))
                    // Clearing local state isn't enough after access_denied:
                    // the rejected account's SSO session cookie survives at
                    // the Auth0 tenant, so a plain retry silently reuses it
                    // and is denied again. End the Auth0 session so the next
                    // sign-in shows a fresh account prompt.
                    void logout({ logoutParams: { returnTo: window.location.origin } })
                }}
            />
        )
    }

    if (!isAuthenticated || !user) {
        return <SignInPage onSignIn={() => void loginWithRedirect()} />
    }

    return (
        <ToastProvider>
            <ApiProvider>
                <ConfirmProvider>
                    <SignedIn user={user} />
                </ConfirmProvider>
            </ApiProvider>
        </ToastProvider>
    )
}
