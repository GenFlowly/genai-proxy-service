/// <reference types="vite/client" />

interface ImportMetaEnv {
    readonly VITE_AUTH0_DOMAIN?: string
    readonly VITE_AUTH0_CLIENT_ID?: string
    readonly VITE_AUTH0_AUDIENCE?: string
    readonly VITE_AUTH0_SCOPE?: string
    readonly VITE_AUTH0_REFRESH_TOKENS?: string
    readonly VITE_AUTH0_CACHE_LOCATION?: string
    readonly VITE_AUTH0_SESSION_CHECK_DAYS?: string
    readonly VITE_BACKEND_URL?: string
    readonly VITE_ENV_LABEL?: string
}

interface ImportMeta {
    readonly env: ImportMetaEnv
}
