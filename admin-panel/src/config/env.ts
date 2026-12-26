import { sessionCheckDays } from './auth0Storage'
import { DEFAULT_BACKEND_URL } from './backend'

export const config = {
    auth0: {
        domain: import.meta.env.VITE_AUTH0_DOMAIN ?? '',
        clientId: import.meta.env.VITE_AUTH0_CLIENT_ID ?? '',
        audience: import.meta.env.VITE_AUTH0_AUDIENCE ?? '',
        /** Extra scopes to request, e.g. "openid profile email offline_access"; unset keeps the SDK default. */
        scope: import.meta.env.VITE_AUTH0_SCOPE?.trim() || undefined,
        /** Rotating refresh tokens instead of silent sign-in in a hidden frame; off unless set to "true". */
        useRefreshTokens: import.meta.env.VITE_AUTH0_REFRESH_TOKENS === 'true',
        /**
         * Where the SDK keeps the session's tokens. 'memory' (any other value) keeps them out of every storage a
         * script on the page can read, and a reload signs in again through Auth0's own session; 'localstorage'
         * keeps them on the device.
         */
        cacheLocation: (import.meta.env.VITE_AUTH0_CACHE_LOCATION === 'localstorage' ? 'localstorage' : 'memory') as 'memory' | 'localstorage',
        /**
         * How long the SDK's "signed in here" hint cookie lasts. With tokens in memory, a reload signs in again only
         * while it exists, so it should match the Auth0 tenant's session lifetime.
         */
        sessionCheckExpiryDays: sessionCheckDays(import.meta.env.VITE_AUTH0_SESSION_CHECK_DAYS),
    },
    backend: {
        baseUrl: import.meta.env.VITE_BACKEND_URL ?? DEFAULT_BACKEND_URL,
    },
    /** The stage this build talks to ("Development", "Production"), shown in the navbar; set per deploy workflow. */
    envLabel: import.meta.env.VITE_ENV_LABEL?.trim() ?? '',
}

/** The backend's host name, e.g. "api-development.genflowly.com", for the footer and the phone menu. */
export function backendHost(): string {
    try {
        return new URL(config.backend.baseUrl).host
    } catch {
        return config.backend.baseUrl
    }
}
