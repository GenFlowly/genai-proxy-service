import type { Auth0ProviderWithConfigOptions } from '@auth0/auth0-react'
import { config } from './env'

/** The panel's Auth0 client, as the provider builds it. */
export function auth0ProviderOptions(origin: string): Omit<Auth0ProviderWithConfigOptions, 'children'> {
    return {
        domain: config.auth0.domain,
        clientId: config.auth0.clientId,
        authorizationParams: {
            redirect_uri: origin,
            audience: config.auth0.audience,
            ...(config.auth0.scope ? { scope: config.auth0.scope } : {}),
        },
        cacheLocation: config.auth0.cacheLocation,
        sessionCheckExpiryDays: config.auth0.sessionCheckExpiryDays,
        useRefreshTokens: config.auth0.useRefreshTokens,
        // Without a refresh token in memory (after a reload), Auth0's session signs the panel in again.
        useRefreshTokensFallback: true,
    }
}
