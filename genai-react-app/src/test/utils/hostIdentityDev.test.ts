import { fakeIdentityBridge, FAKE_HOST_USER, identityOfMode, installFakeIdentityBridge } from '../../utils/hostIdentityDev'
import { hostIdentityBridge, HostIdentity, isHostIdentity, lacksAccount, LOCAL_IDENTITY, macBridge } from '../../utils/macBridge'
import { installMacBridge, removeMacBridge } from '../../pages/SettingsPage/settingsTestUtils'

describe('the fake host identity bridge', () => {
    afterEach(() => removeMacBridge())

    test('identityOfMode names each mode, with the fake account where one is needed', () => {
        expect(identityOfMode('none')).toEqual({ mode: 'none' })
        expect(identityOfMode('local')).toEqual(LOCAL_IDENTITY)
        expect(identityOfMode('cached')).toEqual({ mode: 'cached', user: FAKE_HOST_USER })
        expect(identityOfMode('signedIn')).toEqual({ mode: 'signedIn', user: FAKE_HOST_USER })
    })

    test('installs for a known mode, and the page detects it as a host identity bridge but not as the Mac app', async () => {
        const bridge = installFakeIdentityBridge('local')
        expect(bridge).not.toBeNull()
        expect(hostIdentityBridge()).toBe(bridge)
        expect(macBridge()).toBeNull()
        await expect(hostIdentityBridge()!.identity()).resolves.toEqual(LOCAL_IDENTITY)
    })

    test.each(['', 'bogus', 'LOCAL'])('installs nothing for mode %p', (mode) => {
        expect(installFakeIdentityBridge(mode)).toBeNull()
        expect(hostIdentityBridge()).toBeNull()
    })

    test("never replaces a bridge the host already put there", () => {
        const mac = installMacBridge()
        expect(installFakeIdentityBridge('local')).toBeNull()
        expect((window as { unbiaseCode?: unknown }).unbiaseCode).toBe(mac)
        expect(hostIdentityBridge()).toBeNull()
    })

    test('signIn announces the fake account, signOut this Mac again, and an unsubscribed listener hears nothing', async () => {
        const bridge = fakeIdentityBridge(LOCAL_IDENTITY)
        const heard: HostIdentity[] = []
        const unsubscribe = bridge.onIdentityChange(identity => heard.push(identity))
        await bridge.signIn()
        await expect(bridge.identity()).resolves.toEqual({ mode: 'signedIn', user: FAKE_HOST_USER })
        await bridge.signOut()
        await expect(bridge.identity()).resolves.toEqual(LOCAL_IDENTITY)
        expect(heard.map(i => i.mode)).toEqual(['signedIn', 'local'])
        unsubscribe()
        bridge.set({ mode: 'cached', user: FAKE_HOST_USER })
        expect(heard).toHaveLength(2)
    })
})

describe('host identity helpers', () => {
    afterEach(() => removeMacBridge())

    test('isHostIdentity is true for an announced identity only', () => {
        expect(isHostIdentity(null)).toBe(false)
        expect(isHostIdentity(undefined)).toBe(false)
        expect(isHostIdentity({ mode: 'none' })).toBe(false)
        expect(isHostIdentity(LOCAL_IDENTITY)).toBe(true)
    })

    test('lacksAccount is true for this Mac and for a cached account', () => {
        expect(lacksAccount(LOCAL_IDENTITY)).toBe(true)
        expect(lacksAccount({ mode: 'cached', user: FAKE_HOST_USER })).toBe(true)
        expect(lacksAccount({ mode: 'signedIn', user: FAKE_HOST_USER })).toBe(false)
        expect(lacksAccount(null)).toBe(false)
    })

    test('a version-3 bridge missing one of the identity calls is not an identity bridge', () => {
        installMacBridge({ version: 3, identity: jest.fn() } as never)
        expect(hostIdentityBridge()).toBeNull()
        expect(macBridge()).not.toBeNull()
    })
})
