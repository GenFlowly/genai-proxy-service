import { agentHome, isBundledAgent } from '../../utils/agentHome'
import { LOCAL_IDENTITY, folderChooser } from '../../utils/macBridge'
import { installAgentDataBridge, installMacBridge, removeMacBridge } from '../../pages/SettingsPage/settingsTestUtils'

const bundled = { graphId: 'bundled:codex', isSystem: true }
const system = { graphId: 'GRPSYSTEM0001', isSystem: true }
const minted = { graphId: '6f1d2c3b-4a5e-4f60-8a9b-0c1d2e3f4a5b', isSystem: false }
const server = { graphId: 'GRPOWN0000001', isSystem: false }
const cached = { mode: 'cached' as const, user: { id: 'cust-1', name: 'Ada' } }
const signedIn = { mode: 'signedIn' as const, user: { id: 'cust-1', name: 'Ada' } }

describe('where an agent lives', () => {
    it('knows the bundled defaults by their id and System flag', () => {
        expect(isBundledAgent(bundled)).toBe(true)
        expect(isBundledAgent(system)).toBe(false)
        expect(isBundledAgent({ graphId: 'bundled:mine', isSystem: false })).toBe(false)
    })

    it('says nothing on the website, Built in for a bundled default, On this Mac for your own agents here', () => {
        expect(agentHome(bundled, null)).toBe('builtIn')
        expect(agentHome(bundled, { mode: 'none' })).toBe('builtIn')
        expect(agentHome(minted, null)).toBeNull()
        expect(agentHome(minted, { mode: 'none' })).toBeNull()
        expect(agentHome(system, LOCAL_IDENTITY)).toBeNull()
        expect(agentHome(minted, LOCAL_IDENTITY)).toBe('thisMac')
        expect(agentHome(server, LOCAL_IDENTITY)).toBe('thisMac')
        expect(agentHome(minted, cached)).toBe('thisMac')
        expect(agentHome(server, cached)).toBeNull()
        expect(agentHome(minted, signedIn)).toBe('thisMac')
        expect(agentHome(server, signedIn)).toBeNull()
    })
})

describe('the folder picker', () => {
    afterEach(() => removeMacBridge())

    it('is there only when the Mac app offers chooseFolder, whatever the bridge version', async () => {
        expect(folderChooser()).toBeNull()
        installMacBridge()
        expect(folderChooser()).toBeNull()
        const chooseFolder = jest.fn().mockResolvedValue({ name: 'website', folder: '/Users/ada/website' })
        installAgentDataBridge({ chooseFolder })
        const pick = folderChooser()
        expect(pick).not.toBeNull()
        await expect(pick!()).resolves.toEqual({ name: 'website', folder: '/Users/ada/website' })
        expect(chooseFolder).toHaveBeenCalledTimes(1)
    })
})
