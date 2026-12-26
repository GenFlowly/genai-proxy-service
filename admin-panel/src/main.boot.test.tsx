import { beforeEach, describe, expect, test, vi } from 'vitest'

// What the panel does to this device's storage before it draws anything.
vi.mock('react-dom/client', () => ({ default: { createRoot: () => ({ render: vi.fn() }) }, createRoot: () => ({ render: vi.fn() }) }))
vi.mock('./App', () => ({ default: () => null }))

const SYNTHETIC_REFRESH_TOKEN = 'synthetic-refresh-token-0123456789'

describe('the admin panel at boot', () => {
    beforeEach(() => {
        localStorage.clear()
        vi.resetModules()
    })

    test('removes the Auth0 session an older version kept in localStorage', async () => {
        const client = 'admin-client'
        localStorage.setItem(`@@auth0spajs@@::${client}::https://api.test::openid profile email`, JSON.stringify({
            body: { access_token: 'synthetic-access-token', refresh_token: SYNTHETIC_REFRESH_TOKEN, id_token: 'synthetic-id-token' },
            expiresAt: 4102444800,
        }))
        localStorage.setItem(`@@auth0spajs@@::${client}::@@user@@`, JSON.stringify({ id_token: 'synthetic-id-token' }))
        localStorage.setItem(`a0.spajs.txs.${client}`, JSON.stringify({ nonce: 'n', code_verifier: 'v' }))
        localStorage.setItem('admin-theme', 'dark')

        await import('./main')

        expect(JSON.stringify(Object.entries(localStorage))).not.toContain(SYNTHETIC_REFRESH_TOKEN)
        expect(Object.keys(localStorage).filter(key => key.startsWith('@@auth0spajs@@') || key.startsWith('a0.spajs'))).toEqual([])
        expect(localStorage.getItem('admin-theme')).toBe('dark')
    })
})
