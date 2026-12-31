import { agentConnectionsBridge, MacAgentConnections } from '../../utils/macBridge'
import { installMacBridge, removeMacBridge } from '../../pages/SettingsPage/settingsTestUtils'

const ANSWER: MacAgentConnections = {
    unbiase: { connectors: [] },
    harnesses: [{
        harness: 'claude-code',
        name: 'Claude Code',
        connections: [{
            id: 'claude-code:user:grafana', holder: 'claude-code', harness: 'claude-code', name: 'grafana', kind: 'mac', scope: 'user',
            command: { program: 'docker', args: ['run'] }, envNames: ['GRAFANA_TOKEN'], headerNames: [], status: 'connected', on: true, permissions: {},
        }],
    }],
}

describe("the coding agents' own connections from the Mac app (P-UA-57)", () => {
    afterEach(() => removeMacBridge())

    it('is there only in a Mac app that offers both calls', async () => {
        expect(agentConnectionsBridge()).toBeNull()
        installMacBridge()
        expect(agentConnectionsBridge()).toBeNull()
        installMacBridge({ agentConnections: jest.fn().mockResolvedValue(ANSWER) })
        expect(agentConnectionsBridge()).toBeNull()
        const setAgentConnectionOn = jest.fn().mockResolvedValue({ id: 'claude-code:user:grafana', on: false })
        installMacBridge({ agentConnections: jest.fn().mockResolvedValue(ANSWER), setAgentConnectionOn })
        const bridge = agentConnectionsBridge()!
        await expect(bridge.agentConnections({ refresh: true })).resolves.toEqual(ANSWER)
        await expect(bridge.setAgentConnectionOn('claude-code:user:grafana', false)).resolves.toEqual({ id: 'claude-code:user:grafana', on: false })
        expect(setAgentConnectionOn).toHaveBeenCalledWith('claude-code:user:grafana', false)
    })
})
