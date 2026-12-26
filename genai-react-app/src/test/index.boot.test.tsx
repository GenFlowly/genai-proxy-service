// What the page does to this device's storage before it draws anything.
jest.mock('react-dom/client', () => ({ createRoot: () => ({ render: jest.fn() }) }))
jest.mock('../App', () => () => null)
jest.mock('../serviceWorkerRegistration', () => ({ register: jest.fn(), SW_UPDATE_AVAILABLE_EVENT: 'sw-update-available' }))
jest.mock('../observability/sentry', () => ({ startSentry: jest.fn() }))

const SYNTHETIC_REFRESH_TOKEN = 'synthetic-refresh-token-0123456789'

describe('the web app at boot', () => {
    beforeEach(() => {
        localStorage.clear()
    })

    test('removes the Auth0 session an older version kept in localStorage, refresh token included', () => {
        const client = 'test-client-id'
        localStorage.setItem(`@@auth0spajs@@::${client}::https://api.test::openid profile email offline_access`, JSON.stringify({
            body: { access_token: 'synthetic-access-token', refresh_token: SYNTHETIC_REFRESH_TOKEN, id_token: 'synthetic-id-token' },
            expiresAt: 4102444800,
        }))
        localStorage.setItem(`@@auth0spajs@@::${client}::@@user@@`, JSON.stringify({ id_token: 'synthetic-id-token' }))
        localStorage.setItem(`@@auth0spajs@@::${client}`, JSON.stringify({ keys: ['x'] }))
        localStorage.setItem(`a0.spajs.txs.${client}`, JSON.stringify({ nonce: 'n', code_verifier: 'v' }))
        localStorage.setItem('CU-1_memories_cache_v1', 'a memory')
        localStorage.setItem('theme', 'dark')
        localStorage.setItem('customerId', 'CU-1')

        jest.isolateModules(() => {
            require('../index')
        })

        expect(JSON.stringify(Object.entries(localStorage))).not.toContain(SYNTHETIC_REFRESH_TOKEN)
        // i18next's language detector writes its own preference while the page boots
        expect(Object.keys(localStorage).filter(key => key !== 'i18nextLng').sort()).toEqual(['customerId', 'theme'])
    })
})
