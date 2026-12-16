export const config = {
    auth0: {
        domain: import.meta.env.VITE_AUTH0_DOMAIN ?? '',
        clientId: import.meta.env.VITE_AUTH0_CLIENT_ID ?? '',
        audience: import.meta.env.VITE_AUTH0_AUDIENCE ?? '',
    },
    backend: {
        baseUrl: import.meta.env.VITE_BACKEND_URL ?? 'https://api-development.genflowly.com',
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
