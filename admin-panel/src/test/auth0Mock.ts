import { vi } from 'vitest'

export const TEST_TOKEN = 'test-access-token'

/** What useAuth0 answers in tests; a test changes a field to sign out or fail sign-in. */
export const auth0State = {
    isAuthenticated: true,
    isLoading: false,
    error: undefined as Error | undefined,
    user: {
        sub: 'auth0|admin-test',
        email: 'admin@genflowly.com',
        name: 'Admin Tester',
        picture: undefined as string | undefined,
    },
    getAccessTokenSilently: vi.fn(async () => TEST_TOKEN),
    loginWithRedirect: vi.fn(async () => undefined),
    logout: vi.fn(async () => undefined),
    revokeRefreshToken: vi.fn(async () => undefined),
}

export function resetAuth0State(): void {
    auth0State.isAuthenticated = true
    auth0State.isLoading = false
    auth0State.error = undefined
    auth0State.getAccessTokenSilently.mockReset()
    auth0State.getAccessTokenSilently.mockImplementation(async () => TEST_TOKEN)
    auth0State.loginWithRedirect.mockReset()
    auth0State.logout.mockReset()
    auth0State.revokeRefreshToken.mockReset()
}
