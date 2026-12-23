import { HostIdentity, HostIdentityBridge, HostIdentityMode, HostUser, LOCAL_IDENTITY } from './macBridge'

/** The account the fake bridge signs in as. */
export const FAKE_HOST_USER: HostUser = { id: 'host-dev-user', name: 'Host Dev User', email: 'host-dev-user@example.com' }

const MODES: HostIdentityMode[] = ['none', 'local', 'cached', 'signedIn']

/** The identity a mode stands for, with the fake account where one is needed. */
export function identityOfMode(mode: HostIdentityMode): HostIdentity {
    switch (mode) {
        case 'local': return LOCAL_IDENTITY
        case 'cached': return { mode: 'cached', user: FAKE_HOST_USER }
        case 'signedIn': return { mode: 'signedIn', user: FAKE_HOST_USER }
        default: return { mode: 'none' }
    }
}

export interface FakeIdentityBridge extends HostIdentityBridge {
    /** Announces a new identity to the page, as a host would. */
    set(identity: HostIdentity): void
}

/**
 * A host identity bridge that lives in the page itself: `signIn` makes it the fake account,
 * `signOut` this Mac again, and each change reaches the page's listeners at once.
 */
export function fakeIdentityBridge(initial: HostIdentity): FakeIdentityBridge {
    let current = initial
    const handlers = new Set<(identity: HostIdentity) => void>()
    const set = (identity: HostIdentity) => {
        current = identity
        handlers.forEach(handler => handler(identity))
    }
    return {
        version: 3,
        identity: () => Promise.resolve(current),
        onIdentityChange(handler) {
            handlers.add(handler)
            return () => {
                handlers.delete(handler)
            }
        },
        signIn: () => {
            set(identityOfMode('signedIn'))
            return Promise.resolve()
        },
        signOut: () => {
            set(LOCAL_IDENTITY)
            return Promise.resolve()
        },
        set,
    }
}

/**
 * Puts the fake bridge named by `REACT_APP_HOST_IDENTITY` on the window, for Playwright and the local
 * stack. Nothing happens for an empty or unknown mode, or when a host has already put its bridge there.
 */
export function installFakeIdentityBridge(mode: string, target: Window = window): FakeIdentityBridge | null {
    const host = target as Window & { unbiaseCode?: unknown }
    if (!MODES.includes(mode as HostIdentityMode) || host.unbiaseCode) return null
    const bridge = fakeIdentityBridge(identityOfMode(mode as HostIdentityMode))
    host.unbiaseCode = bridge
    return bridge
}
