import { AIVendorAPIKeyStatus } from '../models/storeCustomerVendorAPIKeys.models'
import { CacheVersions, OnboardCustomerResponse } from '../models/onboardUser.models'
import { StoreCustomerVectorDBConfigResponse, VectorDBConfigStatusValue } from '../models/storeCustomerVectorDBConfig.models'
import { InstructionResponse } from '../models/instruction.models'
import { HostIdentity } from '../utils/macBridge'

export interface User {
    sub: string;
    email?: string;
    name?: string;
    picture?: string;
}

// Central place for feature entitlements. Derived from auth state so
// components never gate features on ad-hoc checks.
export interface Entitlements {
    canShare: boolean;
}

export interface AuthContextType {
    user: User | null;
    isAuthenticated: boolean;
    // Auth0-level session state: true as soon as the SDK holds a valid session,
    // before /onboard returns a customerId (while strict isAuthenticated is
    // still false). Use this for "attach a token?" / "redirect to login?"
    // decisions; keep strict isAuthenticated for feature gating.
    isSessionAuthenticated: boolean;
    entitlements: Entitlements;
    isLoading: boolean;
    // No Auth0 session once the SDK has loaded: nothing account-specific can
    // load, so UI asks the user to log in instead of reporting it empty.
    isSignedOut: boolean;
    // The host announced another account and the page still holds the one before:
    // nothing of an account is on the page until it is forgotten.
    isSwitchingAccount: boolean;
    // True while the background /onboard sync is in flight for an
    // authenticated user; strict isAuthenticated stays false until it succeeds
    isOnboarding: boolean;
    isInstructionsLoaded: boolean;
    // null until the first /onboard sync resolves; false means this account has
    // never dismissed the first-time setup wizard
    onboardingCompleted: boolean | null;
    completeOnboarding: () => Promise<void>;
    aiDataConsentRequired: boolean;
    aiDataConsentAt: string | null;
    acceptAiDataConsent: () => Promise<void>;
    loginWithRedirect: (options?: any) => Promise<void>;
    logout: (options: { returnTo: string; localOnly?: boolean }) => void;
    getAccessTokenSilently: () => Promise<string>;
    customerId: string | null;
    setCustomerId: (id: string | null) => void;
    aiVendorAPIKeyStatusList: AIVendorAPIKeyStatus[];
    /** Null while nobody knows whether there is one. */
    vectorDBConfigStatusList: {
        vendor: string;
        isConfigValid: boolean;
        status: VectorDBConfigStatusValue;
        updateSuccessful: boolean;
        savedAt?: string | null;
    }[] | null;
    updateVendorApiKeyStatus: (status: AIVendorAPIKeyStatus) => void;
    updateVectorDBConfigStatus: (status: StoreCustomerVectorDBConfigResponse['configStatus']) => void;
    aiConfigPreferences: OnboardCustomerResponse['aiConfigPreferences'] | null;
    updateAiConfigPreferences: (
        partial: Partial<NonNullable<OnboardCustomerResponse['aiConfigPreferences']>>
    ) => void;
    customerInstructions: InstructionResponse[];
    refreshInstructions: () => Promise<void>;
    /** Re-runs the /onboard sync, e.g. after a change that invalidates the cached key statuses. */
    resyncAccount: () => void;
    /** Every key was to be removed: forgets the vector database and asks the server again. */
    keysWereRemoved: () => void;
    /** Asks again which AI provider keys and which vector database are stored. Never fails: the lists then stay as they are. */
    reloadKeys: () => Promise<void>;
    updateInstruction: (instruction: InstructionResponse) => void;
    customerName?: string;
    customerPicture?: string;
    // Server-side mutation counters from the last /onboard sync; null until it
    // resolves (or when the server couldn't read them — no gating that session)
    cacheVersions: CacheVersions | null;
    // The identity the host announced (local, cached or signedIn), under which
    // the page is signed in without Auth0; null on the website and when the
    // host leaves the sign-in to the page
    hostIdentity: HostIdentity | null;
}