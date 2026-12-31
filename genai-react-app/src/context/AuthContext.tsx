import React, {
    createContext,
    useCallback,
    useContext,
    useEffect,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
} from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { AuthContextType, User } from '../types/auth.types'
import { engineBridge, HostIdentity, hostToken, HostUser, hostIdentityBridge, isHostIdentity, lacksAccount } from '../utils/macBridge'
import { config } from '../config/env'
import { onboardCustomer } from '../services/onboardUserService'
import { acceptAiDataConsent as acceptAiDataConsentRequest, completeOnboarding as completeOnboardingRequest } from '../services/userService'
import { CacheVersions, OnboardCustomerResponse } from '../models/onboardUser.models'
import { AIVendorAPIKeyStatus } from '../models/storeCustomerVendorAPIKeys.models'
import { InstructionResponse } from '../models/instruction.models'
import { StoreCustomerVectorDBConfigResponse } from '../models/storeCustomerVectorDBConfig.models'
import { clearHistoryCache } from '../components/widgets/ConversationHistoryWidget/historyCache'
import { memoriesCache } from '../services/memoriesService'
import { clearRecentInstructionsCache } from '../components/common/InstructionPickerModal/recentInstructionsCache'
import { forgetAllConversationPaths } from '../hooks/lastConversationPath'
import { customerKey } from '../utils/storageKeys'
import { queryClient } from '../queryClient'
import {
    getAiPreferences,
    mergeAiPreferences,
    replaceAiPreferences,
    setAiPreferencesCustomer,
    subscribeAiPreferences,
} from '../stores/aiPreferencesStore'
import {
    getInstructions,
    replaceInstructions,
    seedInstructions,
    setInstructionsCustomer,
    subscribeInstructions,
    upsertInstruction,
} from '../stores/instructionsStore'
import { replacePaygoAccount, setPaygoCustomer } from '../stores/paygoStore'
import {
    endAuth0Session,
    leaveEndedSession,
    leaveTakenOverTab,
    openSignOutChannel,
    pendingSignOut,
    recordSignIn,
    SIGN_OUT_KEYS,
    SignOutChannel,
} from '../utils/signOut'
import { leavePage, sameStay, setPageAccount } from '../utils/accountFetch'
import { forgetGrants } from '../services/sharingService'
import { tokenSubject } from '../utils/parseJwt'

const AuthContext = createContext<AuthContextType | null>(null)

// Preferences and instructions live in their own module stores so mutation
// services can write through to them. Vendor key statuses are deliberately
// NOT persisted (credential-adjacent — see utils/storageKeys.ts): they live
// in React state only and repopulate from each /onboard sync.

// Delay before a failed background onboard is re-attempted (also re-attempted
// sooner if the tab regains visibility)
const ONBOARD_RETRY_DELAY_MS = 45_000

/** The tab's content caches (utils/contentStorage.ts), which no other tab shares. */
function forgetTabStorage(): void {
    try {
        sessionStorage.clear()
    } catch (e) {
        console.warn('Failed to clear sessionStorage on logout', e)
    }
}

const SURVIVORS: readonly string[] = ['theme', ...SIGN_OUT_KEYS]

/**
 * Wipes ALL of localStorage so no user data survives the session on this machine — a `${customerId}_`
 * prefix sweep proved leaky (unprefixed cache keys survived it). The Auth0 SDK's localstorage token cache
 * goes too; safe because the session ends right after. The device-level theme preference and the sign-out
 * times other tabs check (utils/signOut.ts) are the deliberate survivors. They are never written here: every
 * other tab hears a write of the sign-out time as a sign-out from now.
 */
function forgetDeviceStorage(): void {
    try {
        const keys = Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i))
        for (const key of keys) {
            if (key !== null && !SURVIVORS.includes(key)) localStorage.removeItem(key)
        }
    } catch (e) {
        console.warn('Failed to clear localStorage on logout', e)
    }
}

function forgetStoredAccount(): void {
    forgetDeviceStorage()
    forgetTabStorage()
}

const personOf = (user: Partial<User>): User => ({
    sub: user.sub || '',
    email: user.email || '',
    name: user.name || '',
    picture: user.picture,
})

/** What a token request answers once the tab is signing out: the shape every caller already treats as a session that ended. */
function signedOutError(): Error & { error: string } {
    return Object.assign(new Error('Login required'), { error: 'login_required' })
}

/**
 * The identity the host announces through its bridge: undefined while the bridge is still
 * answering, null without a bridge or when the host leaves the sign-in to the page (`none`).
 * A change the host announces later lands here the same way, without a reload.
 */
function useHostIdentity(): HostIdentity | null | undefined {
    const [identity, setIdentity] = useState<HostIdentity | null | undefined>(() => (hostIdentityBridge() ? undefined : null))
    useEffect(() => {
        const bridge = hostIdentityBridge()
        if (!bridge) return
        let listening = true
        const apply = (next: HostIdentity) => {
            if (!listening) return
            const announced = isHostIdentity(next) ? next : null
            // At once, not with the render: an answer on its way must find the account changed already
            setPageAccount(announced && hostToken(announced.user.id))
            setIdentity(announced)
        }
        const unsubscribe = bridge.onIdentityChange(apply)
        bridge.identity().then(apply, (error) => {
            console.error('The host did not say who the app is', error)
            apply({ mode: 'none' })
        })
        return () => {
            listening = false
            setPageAccount(undefined)
            unsubscribe()
        }
    }, [])
    return identity
}

export const AuthProvider = ({ children }: { children: React.ReactNode }): React.ReactElement => {
    const auth0 = useAuth0()
    const hostIdentityState = useHostIdentity()
    const hostIdentity = isHostIdentity(hostIdentityState) ? hostIdentityState : null
    const hostUser: HostUser | null = hostIdentity?.user ?? null
    // Under a host identity the page is that identity: Auth0 is never asked anything, and the
    // host's bridge answers for the session instead.
    const hostBridge = hostIdentity ? hostIdentityBridge() : null
    const hostSessionUser = useMemo(() => hostUser
        ? { sub: hostUser.id, email: hostUser.email ?? '', name: hostUser.name, picture: hostUser.picture }
        : null, [hostUser])
    const auth0User = hostIdentity ? hostSessionUser : auth0.user
    const isAuthenticated = hostIdentity ? true : auth0.isAuthenticated
    // Without an Auth0 application there is no session to wait for: the page is signed out.
    const auth0Loading = hostIdentity ? false : hostIdentityState === undefined || (config.auth0.configured && auth0.isLoading)
    // Its functions, not `auth0` itself: that is a new value with every change of its state, and what
    // depends on it, such as opening a chat, would run again
    const {
        logout: auth0Logout, revokeRefreshToken, loginWithRedirect: auth0LoginWithRedirect,
        getAccessTokenSilently: originalGetAccessTokenSilently,
    } = auth0
    // Set once this tab ends its session (its own Log out, or one in another tab): from then on it asks
    // for no token, starts no sign-in and applies no account it was still fetching, until the page leaves.
    const signingOutRef = useRef(false)
    const signOutChannelRef = useRef<SignOutChannel | null>(null)

    const [customerId, setCustomerId] = useState<string | null>(() =>
        localStorage.getItem('customerId')
    )
    const [aiVendorAPIKeyStatusList, setAiVendorAPIKeyStatusList] = useState<AIVendorAPIKeyStatus[]>([])
    // null until the server has said which there are: it leaves them out when it can't read them.
    const [vectorDBConfigStatusList, setVectorDBConfigStatusList] = useState<any[] | null>(null);
    // null until the first /onboard sync resolves; false drives the first-time
    // setup wizard gate in AppContent — distinct from isOnboarding below, which
    // means "the /onboard sync call itself is in flight"
    const [onboardingCompleted, setOnboardingCompleted] = useState<boolean | null>(null)
    const [aiDataConsentRequired, setAiDataConsentRequired] = useState(false)
    const [aiDataConsentAt, setAiDataConsentAt] = useState<string | null>(null)
    // Preferences and instructions live in module stores (not React state) so
    // mutation services write through to them; this context just subscribes.
    const aiConfigPreferences = useSyncExternalStore(subscribeAiPreferences, getAiPreferences)
    const customerInstructions = useSyncExternalStore(subscribeInstructions, getInstructions)
    const [customerName, setCustomerName] = useState<string | undefined>(undefined)
    const [customerPicture, setCustomerPicture] = useState<string | undefined>(undefined)
    // Version gating stays off (null) until the /onboard sync delivers real
    // counters — a cache must never be trusted on the strength of a guess.
    const [cacheVersions, setCacheVersions] = useState<CacheVersions | null>(null)
    const [isInternalLoading, setIsInternalLoading] = useState(true)
    const [isInstructionsLoaded, setIsInstructionsLoaded] = useState(false)
    // Deferred re-attempt for a failed background onboard: bumping the counter
    // re-runs the onboard effect; the ref marks that a retry is warranted
    const [onboardAttempt, setOnboardAttempt] = useState(0)
    const onboardFailedRef = useRef(false)

    // ✅ Effect 0: Handle Unauthenticated State to clear loading
    useEffect(() => {
        if (!auth0Loading && !isAuthenticated) {
            setIsInternalLoading(false)
        }
    }, [auth0Loading, isAuthenticated])

    // Persist customerId & Load cached prefs
    useEffect(() => {
        if (customerId) {
            localStorage.setItem('customerId', customerId)
            setAiPreferencesCustomer(customerId)
            setInstructionsCustomer(customerId)
            setPaygoCustomer(customerId)
            // Vendor statuses were persisted here before the no-credential-caching
            // rule; logout clears all of localStorage, but an upgraded session that
            // never logs out would carry the orphan forever.
            try { localStorage.removeItem(customerKey(customerId, 'vendor_api_key_statuses')) } catch { /* ignore */ }
        } else {
            // A tab leaving a session that ended elsewhere leaves the device's storage to the tabs still signed in
            if (!signingOutRef.current) localStorage.removeItem('customerId')
            setAiPreferencesCustomer(null)
            setInstructionsCustomer(null)
            setPaygoCustomer(null)
        }
    }, [customerId])

    // The host announced another identity: nothing of the one before stays on the page.
    // The /onboard sync that follows fills the account in again. The first identity at boot
    // changes nothing, so the lists cached for it paint at once as they do on the website.
    const hostUserId = hostUser?.id ?? null
    const [shownHostUserId, setShownHostUserId] = useState(hostUserId)
    // The person this page was opened for: the first one Auth0 names, and the subject of its first token. A page
    // that is signed in stays that person's until it is left.
    const personRef = useRef<{ user: string | null; subject: string | null }>({ user: null, subject: null })
    const auth0UserId = hostIdentity ? null : auth0.user?.sub ?? null
    if (personRef.current.user === null) personRef.current.user = auth0UserId
    const isTakenOver = auth0UserId !== null && auth0UserId !== personRef.current.user
    const isSwitchingAccount = isTakenOver || (shownHostUserId !== null && shownHostUserId !== hostUserId)
    useEffect(() => {
        if (shownHostUserId === hostUserId) return
        setShownHostUserId(hostUserId)
        if (shownHostUserId === null) return
        forgetGrants()
        clearHistoryCache()
        memoriesCache.clear()
        clearRecentInstructionsCache()
        forgetAllConversationPaths()
        queryClient.clear()
        setCustomerId(null)
        setAiVendorAPIKeyStatusList([])
        setVectorDBConfigStatusList([])
        setCacheVersions(null)
        setOnboardingCompleted(null)
        setAiDataConsentRequired(false)
        setAiDataConsentAt(null)
        setCustomerName(undefined)
        setCustomerPicture(undefined)
    }, [hostUserId, shownHostUserId])

    // What of the account only this tab holds: module caches, its sessionStorage, the react-query cache.
    const forgetTabAccount = useCallback((): void => {
        leavePage()
        forgetGrants()
        clearHistoryCache()
        memoriesCache.clear()
        clearRecentInstructionsCache()
        // The departing account's conversations, which Chat and Build link back to in this tab
        forgetAllConversationPaths()
        forgetTabStorage()
        queryClient.clear()
    }, [])

    const forgetAccountState = useCallback((): void => {
        setCustomerId(null)
        setAiVendorAPIKeyStatusList([])
        setAiPreferencesCustomer(null)
        setInstructionsCustomer(null)
        setPaygoCustomer(null)
        setVectorDBConfigStatusList([])
        setCacheVersions(null)
    }, [])

    // Everything of the account this tab holds, the device's storage included.
    const forgetAccount = useCallback((): void => {
        forgetTabAccount()
        forgetDeviceStorage()
        forgetAccountState()
    }, [forgetTabAccount, forgetAccountState])

    // Revokes this tab's refresh token and goes through Auth0's logout, which ends the session a new tab
    // would sign in from. A reply still arriving before the page leaves can't keep the account in storage.
    const endSessionHere = useCallback((returnTo: string): void => {
        signingOutRef.current = true
        window.addEventListener('pagehide', forgetStoredAccount, { once: true })
        endAuth0Session({ revokeRefreshToken, logout: auth0Logout }, { logoutParams: { returnTo } })
            .catch(error => console.error('Auth0 could not sign this tab out', error))
    }, [auth0Logout, revokeRefreshToken])

    const logout = useCallback(({ returnTo, localOnly }: { returnTo: string; localOnly?: boolean }): void => {
        // Under a host identity the page holds no session of its own: a refusal from the host is
        // not an expired session, and only the person's own Log out reaches the host's sign-out.
        if (hostBridge) {
            if (!localOnly) hostBridge.signOut().catch(error => console.error('The host could not sign out', error))
            return
        }
        if (signingOutRef.current) return
        forgetAccount()
        if (localOnly) {
            auth0Logout({ logoutParams: { returnTo }, openUrl: false })
            return
        }
        // Every other tab holds tokens of its own and ends its session too
        signOutChannelRef.current?.announce()
        endSessionHere(returnTo)
    }, [auth0Logout, hostBridge, forgetAccount, endSessionHere])

    // The earliest this tab's session can date from: a sign-out recorded before it is not this session's.
    const sessionSinceRef = useRef(Date.now())
    const handledSignOutAtRef = useRef(0)

    // A tab still signing in, or signed in, when another tab signed out ends its session as that tab did,
    // unless a session began after that sign-out (heard late, by a tab that slept): it then leaves its own
    // without ending the newer one. A signed-out tab only forgets what it holds.
    const onMaybeSignedOutRef = useRef<(told?: boolean) => void>(() => {})
    onMaybeSignedOutRef.current = (told = false) => {
        if (signingOutRef.current) return
        const pending = pendingSignOut(sessionSinceRef.current, handledSignOutAtRef.current, told)
        if (!pending) return
        handledSignOutAtRef.current = pending.at
        if (!auth0Loading && !isAuthenticated) {
            forgetTabAccount()
            return
        }
        if (pending.signedInAgain) {
            signingOutRef.current = true
            forgetTabAccount()
            forgetAccountState()
            window.addEventListener('pagehide', forgetTabStorage, { once: true })
            leaveEndedSession({ revokeRefreshToken }, window.location.origin)
                .catch(error => console.error('This tab could not leave the session that ended', error))
            return
        }
        forgetAccount()
        endSessionHere(window.location.origin)
    }
    // This person's session ended without a sign-out, and Auth0 answered the page from the session the browser
    // holds by now, somebody else's: nothing of this page goes out in that person's name, nor shows under it.
    const leaveTakenOver = useCallback((): void => {
        if (signingOutRef.current) return
        signingOutRef.current = true
        forgetTabAccount()
        forgetAccountState()
        leaveTakenOverTab(window.location.origin)
    }, [forgetTabAccount, forgetAccountState])
    useEffect(() => {
        if (isTakenOver) leaveTakenOver()
    }, [isTakenOver, leaveTakenOver])

    const underHostIdentity = !!hostIdentity
    useEffect(() => {
        if (!underHostIdentity && isAuthenticated) recordSignIn(sessionSinceRef.current)
    }, [underHostIdentity, isAuthenticated])
    useEffect(() => {
        // The host owns a host identity's session
        if (underHostIdentity) return
        const channel = openSignOutChannel(told => onMaybeSignedOutRef.current(told))
        signOutChannelRef.current = channel
        return () => {
            channel.close()
            if (signOutChannelRef.current === channel) signOutChannelRef.current = null
        }
    }, [underHostIdentity])

    const loginWithRedirect = useCallback(async (options?: any): Promise<void> => {
        if (hostBridge) {
            await hostBridge.signIn()
            return
        }
        if (signingOutRef.current) return
        await auth0LoginWithRedirect(options)
    }, [hostBridge, auth0LoginWithRedirect])

    const getAccessTokenSilently = useCallback(async (): Promise<string> => {
        // For the account on the page: a call that is still tried after a switch is refused, never the next account's
        if (hostUserId !== null) return hostToken(hostUserId)
        // Another tab may have signed out, and somebody else in, before this one heard of it: Auth0 would answer with their token
        const stillSignedIn = () => {
            onMaybeSignedOutRef.current()
            if (signingOutRef.current) throw signedOutError()
        }
        stillSignedIn()
        let token: string
        try {
            token = await originalGetAccessTokenSilently()
        } catch (error: any) {
            if (
                error?.error === 'login_required' ||
                error?.error === 'consent_required' ||
                error?.message?.includes('Login required')
            ) {
                logout({ returnTo: window.location.origin, localOnly: true })
            }
            throw error
        }
        stillSignedIn()
        const subject = tokenSubject(token)
        if (personRef.current.subject === null) personRef.current.subject = subject
        if (subject !== null && subject !== personRef.current.subject) {
            leaveTakenOver()
            throw signedOutError()
        }
        return token
    }, [hostUserId, originalGetAccessTokenSilently, logout, leaveTakenOver])

    // Identity-stable set: consumers key fetch effects on this array (AIVendorWidget re-requests /models when it
    // changes), so an unchanged list must keep its previous identity or every onboard sync double-fires those requests.
    const showVendorKeys = useCallback((fresh: AIVendorAPIKeyStatus[]) => {
        setAiVendorAPIKeyStatusList(prev => JSON.stringify(prev) === JSON.stringify(fresh) ? prev : fresh)
    }, [])

    // Onboard/Sync user when authenticated
    useEffect(() => {
        let retryTimer: ReturnType<typeof setTimeout> | null = null
        // An answer that comes after another account, or a newer sync, took this one's place is nobody's
        let superseded = false

        const onboard = async () => {
            if (isAuthenticated && auth0User) {
                // Ensure we are loading (matches initial state, but safe to set)
                setIsInternalLoading(true)
                try {
                    const token = await getAccessTokenSilently()

                    const onboardData = await onboardCustomer(personOf(auth0User), token)
                    if (signingOutRef.current || superseded) return
                    if (onboardData) {
                        if (onboardData.customerId) {
                            setCustomerId(onboardData.customerId)
                        }
                        if (onboardData.aiVendorAPIKeyStatusList) {
                            showVendorKeys(onboardData.aiVendorAPIKeyStatusList)
                        }
                        if (onboardData.customerInstructions) {
                            seedInstructions(onboardData.customerId ?? null, onboardData.customerInstructions)
                        }
                        if (onboardData.customerName) setCustomerName(onboardData.customerName)
                        if (onboardData.customerPicture) setCustomerPicture(onboardData.customerPicture)

                        if (onboardData.aiConfigPreferences && onboardData.customerId) {
                            replaceAiPreferences(onboardData.customerId, onboardData.aiConfigPreferences)
                        }
                        if (onboardData.customerId) {
                            replacePaygoAccount(onboardData.customerId, onboardData)
                        }
                        if (onboardData.vectorDBConfigStatusList) {
                            setVectorDBConfigStatusList(onboardData.vectorDBConfigStatusList);
                        }
                        setCacheVersions(prev => {
                            const fresh = onboardData.cacheVersions ?? null
                            return JSON.stringify(prev) === JSON.stringify(fresh) ? prev : fresh
                        })
                        setOnboardingCompleted(onboardData.onboardingCompleted)
                        setAiDataConsentRequired(onboardData.aiDataConsentRequired === true)
                        setAiDataConsentAt(onboardData.aiDataConsentAt ?? null)
                    }
                    onboardFailedRef.current = false
                    console.log('User onboarded successfully');
                } catch (error: any) {
                    if (superseded) return
                    console.error('Failed to onboard user:', error)
                    // If we fail to get a token, it likely means the session is invalid
                    // despite isAuthenticated being true (stale cache).
                    if (error?.error === 'login_required' || error?.error === 'consent_required' || error?.message?.includes('Login required')) {
                        console.log('Session invalid, logging out...')
                        logout({ returnTo: window.location.origin, localOnly: true })
                    } else {
                        // Transient failures (backend 500, network) must not destroy the
                        // Auth0 session — the user stays logged in on cached data and the
                        // sync heals itself: re-attempt after a delay (or sooner, when the
                        // tab regains visibility). Each failed attempt schedules exactly
                        // one deferred retry.
                        console.error('Onboarding failed, scheduling deferred re-attempt', error)
                        onboardFailedRef.current = true
                        retryTimer = setTimeout(() => {
                            setOnboardAttempt(attempt => attempt + 1)
                        }, ONBOARD_RETRY_DELAY_MS)
                    }
                } finally {
                    if (!superseded) setIsInternalLoading(false)
                }
            }
        }

        // Ensure we don't run this excessively; depends on auth0User state
        if (isAuthenticated && auth0User) {
            onboard()
        }

        return () => {
            superseded = true
            if (retryTimer) clearTimeout(retryTimer)
        }
    }, [isAuthenticated, auth0User, getAccessTokenSilently, logout, onboardAttempt, showVendorKeys])

    // A failed background onboard is repeated without waiting out the retry timer as soon as the
    // user comes back to the tab, or the Mac app's engine is ready to answer it
    const repeatFailedOnboard = useCallback(() => {
        if (!onboardFailedRef.current) return
        onboardFailedRef.current = false
        setOnboardAttempt(attempt => attempt + 1)
    }, [])
    useEffect(() => engineBridge()?.onEngine(({ kind }) => { if (kind === 'ready') repeatFailedOnboard() }), [repeatFailedOnboard])

    // Proactive session check: when the user returns to the tab after being idle,
    // verify the refresh token is still valid. If not, logout immediately so the
    // UI shows the Login button instead of appearing to be logged in.
    useEffect(() => {
        if (!isAuthenticated) return

        const checkSession = async () => {
            if (document.visibilityState !== 'visible') return
            repeatFailedOnboard()
            try {
                await getAccessTokenSilently()
            } catch (error: any) {
                if (
                    error?.error === 'login_required' ||
                    error?.error === 'consent_required' ||
                    error?.message?.includes('Login required')
                ) {
                    logout({ returnTo: window.location.origin, localOnly: true })
                }
            }
        }

        document.addEventListener('visibilitychange', checkSession)
        return () => document.removeEventListener('visibilitychange', checkSession)
    }, [isAuthenticated, getAccessTokenSilently, logout, repeatFailedOnboard])



    // Map Auth0 User to our User type
    // Strict Display: Do not fall back to Auth0 profile for name/picture if backend failed.
    // Under a host identity the host's own name and picture stand in where the account has none.
    const user: User | null = auth0User ? {
        sub: auth0User.sub || '',
        email: auth0User.email || '',
        name: customerName || (hostUser?.name ?? ''), // Strictly prefer backend name; empty if missing
        picture: customerPicture ?? hostUser?.picture, // Strictly prefer backend picture; undefined if missing
    } : null

    const resyncAccount = useCallback(() => {
        setOnboardAttempt(attempt => attempt + 1)
    }, [])

    // What was known of the vector database says nothing any more, also when the next sync can't tell.
    const keysWereRemoved = useCallback(() => {
        setVectorDBConfigStatusList(null)
        resyncAccount()
    }, [resyncAccount])

    // Without the sync's isOnboarding, which takes the setup wizard and its half-typed fields off the page
    const reloadKeys = useCallback(async (): Promise<void> => {
        if (!auth0User) return
        const stays = sameStay()
        try {
            const account = await onboardCustomer(personOf(auth0User), await getAccessTokenSilently())
            if (!stays() || signingOutRef.current) return
            if (account?.aiVendorAPIKeyStatusList) showVendorKeys(account.aiVendorAPIKeyStatusList)
            if (account?.vectorDBConfigStatusList) setVectorDBConfigStatusList(account.vectorDBConfigStatusList)
        } catch (error) {
            console.error('Failed to reload the keys', error)
        }
    }, [auth0User, getAccessTokenSilently, showVendorKeys])

    const refreshInstructions = useCallback(async () => {
        try {
            let token = ""
            if (isAuthenticated && auth0User) {
                token = await getAccessTokenSilently()
            }
            const { getCustomerInstructions } = await import('../services/instructionService')
            const response = await getCustomerInstructions(token)
            if (token) replaceInstructions(customerId, response.instructions)
            else seedInstructions(customerId, response.instructions)
        } catch (error) {
            console.error('Failed to refresh instructions', error)
        } finally {
            setIsInstructionsLoaded(true)
        }
    }, [isAuthenticated, auth0User, getAccessTokenSilently, customerId])

    // Thin delegation kept for existing consumers — the store is the source
    // of truth, and instructionService writes through to it on its own.
    const updateInstruction = (instruction: InstructionResponse) => {
        upsertInstruction(instruction)
    }

    const updateVendorApiKeyStatus = (status: AIVendorAPIKeyStatus) => {
        setAiVendorAPIKeyStatusList(prev => {
            const index = prev.findIndex(s => s.aiVendor === status.aiVendor)
            let updated: AIVendorAPIKeyStatus[]
            if (index !== -1) {
                updated = [...prev]
                updated[index] = status
            } else {
                updated = [...prev, status]
            }
            return updated
        })
        // A key save that chose the vendor's model (its first key on the Mac, UA-667) was mirrored into
        // preferredModels by the backend; mirrored here too, the Models card switches the vendor on at once
        // instead of at the next /onboard. A model the person already prefers for the vendor stays.
        const preferred = aiConfigPreferences?.preferredModels ?? []
        if (status.selectedModel && !preferred.some(m => m.aiVendor === status.aiVendor && m.model)) {
            mergeAiPreferences({ preferredModels: [...preferred, { aiVendor: status.aiVendor, model: status.selectedModel }] })
        }
    }

    /**
     * Thin delegation kept for existing consumers. Mutation services write
     * through to the preferences store themselves — reach for this only for
     * local-only adjustments that have no service call.
     */
    const updateAiConfigPreferences = (
        partial: Partial<NonNullable<OnboardCustomerResponse['aiConfigPreferences']>>
    ) => {
        mergeAiPreferences(partial)
    }

    // Not optimistic: callers (the onboarding wizard) keep showing the current
    // step and surface an inline error on failure, rather than this dismissing
    // the wizard before the server has actually recorded completion.
    const completeOnboarding = useCallback(async (): Promise<void> => {
        const token = await getAccessTokenSilently()
        await completeOnboardingRequest(token)
        setOnboardingCompleted(true)
    }, [getAccessTokenSilently])

    const acceptAiDataConsent = useCallback(async (): Promise<void> => {
        const token = await getAccessTokenSilently()
        setAiDataConsentAt(await acceptAiDataConsentRequest(token))
        setAiDataConsentRequired(false)
    }, [getAccessTokenSilently])

    const updateVectorDBConfigStatus = (status: StoreCustomerVectorDBConfigResponse['configStatus']) => {
        setVectorDBConfigStatusList(prev => [...(prev ?? []).filter(s => s.vendor !== status.vendor), status])
    }

    // Strict Authentication: Considered authenticated ONLY if Auth0 says so AND we have a customerId (onboard success).
    const isStrictlyAuthenticated = isAuthenticated && !!customerId && !isSwitchingAccount

    // Central entitlements: single source of truth for what the customer may do.
    // Sharing requires a logged-in (onboarded) customer with an account the cloud can reach:
    // not This Mac, nor an account the Mac remembers while offline.
    const entitlements = {
        canShare: isStrictlyAuthenticated && !lacksAccount(hostIdentity),
    }

    const contextValue: AuthContextType = {
        user,
        isAuthenticated: isStrictlyAuthenticated,
        // Auth0 session exists (token calls can succeed) even while /onboard is
        // still in flight and strict isAuthenticated is false. Treating that
        // window as "logged out" caused a redirect-to-login loop on deep links.
        isSessionAuthenticated: isAuthenticated,
        entitlements,
        // Only Auth0 SDK init gates rendering: with the in-memory token cache, one
        // silent sign-in on Auth0's domain.
        // The /onboard sync runs in the background — consumers that care use
        // isOnboarding — so a slow backend never blocks first paint.
        isLoading: auth0Loading,
        isSignedOut: !auth0Loading && !isAuthenticated,
        isSwitchingAccount,
        isOnboarding: isAuthenticated && isInternalLoading,
        isInstructionsLoaded,
        onboardingCompleted,
        completeOnboarding,
        aiDataConsentRequired,
        aiDataConsentAt,
        acceptAiDataConsent,
        customerId,
        setCustomerId,
        loginWithRedirect,
        logout,
        getAccessTokenSilently,
        aiVendorAPIKeyStatusList,
        vectorDBConfigStatusList, // Added vectorDBConfigStatusList to context
        updateVendorApiKeyStatus,
        updateVectorDBConfigStatus,
        aiConfigPreferences,
        updateAiConfigPreferences,
        customerInstructions,
        refreshInstructions,
        resyncAccount,
        keysWereRemoved,
        reloadKeys,
        updateInstruction,
        customerName,
        customerPicture,
        cacheVersions,
        hostIdentity,
    }

    return (
        <AuthContext.Provider value={contextValue}>{children}</AuthContext.Provider>
    )
}

export const useAuth = (): AuthContextType => {
    const context = useContext(AuthContext)
    if (!context) throw new Error('useAuth must be used within an AuthProvider')
    return context
}
