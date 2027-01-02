import { connectionName, connectionWhere } from './agentConnectionText'

/** The list shows each of an agent's connections as a person knows it, and tells two of the same name apart. */
describe('the words for one of an agent\'s connections', () => {
    it('names a plugin\'s server by its own name', () => {
        const figma = { kind: 'plugin' as const, name: 'plugin:figma:figma' }
        expect(connectionName(figma)).toBe('figma')
        expect(connectionName({ kind: 'plugin', name: 'plugin:tools:linear-server' })).toBe('linear-server')
    })

    it('names an account connector without the claude.ai prefix, and keeps other names as they are', () => {
        expect(connectionName({ kind: 'account', name: 'claude.ai Gmail' })).toBe('Gmail')
        expect(connectionName({ kind: 'mac', name: 'grafana' })).toBe('grafana')
        expect(connectionName({ kind: 'remote', name: 'plugin:not-a-plugin' })).toBe('plugin:not-a-plugin')
    })

    it('names the folder of a folder\'s own entry that runs on this Mac, so two of one name differ', () => {
        const mine = connectionWhere({ kind: 'mac', scope: 'user' })
        const folders = connectionWhere({ kind: 'mac', scope: 'folder', folder: '/Users/someone/work/api/' })
        expect(mine).toEqual({ mono: false, key: 'settingsPage.connectorsSettings.agentWhere.mac' })
        expect(folders).toEqual({ mono: false, key: 'settingsPage.connectorsSettings.agentWhere.macInFolder', params: { folder: 'api' } })
        expect(connectionWhere({ kind: 'remote', scope: 'folder', folder: '/x', address: 'https://mcp.linear.app/mcp' })).toMatchObject({ mono: true })
    })
})
