import { describe, expect, it } from 'vitest'
import { mcpToolName, toOwnToolOptions } from './ownTools'
import { CustomerTool } from '../models/ownTools.models'

const row = (over: Partial<CustomerTool>): CustomerTool => ({
    name: 'tool', description: 'A tool.', provider: 'http', status: 'active', origin: 'manual', originRef: '', ...over,
})

describe('the admin account’s own tools in the agent editor', () => {
    it('names an MCP tool <connector>_<tool> as the runtime does', () => {
        expect(mcpToolName(' Linear ', 'Create Issue!')).toBe('linear_create_issue')
        expect(mcpToolName('svc', 'x'.repeat(80))).toHaveLength(64)
    })

    it('offers active HTTP tools and the tools an active MCP connector pins, grouped under its label', () => {
        const tools = [
            row({ name: 'weather_lookup', description: 'Looks up the weather.' }),
            row({ name: 'drafted', status: 'draft' }),
            row({ name: 'web_search' }),
            row({ name: 'linear', provider: 'mcp', discoveredTools: JSON.stringify([{ name: 'create_issue', description: 'Creates an issue.' }, { name: '' }]) }),
            row({ name: 'off', provider: 'mcp', status: 'disabled', discoveredTools: JSON.stringify([{ name: 'ping' }]) }),
        ]
        expect(toOwnToolOptions(tools, [{ id: 'linear', kind: 'mcp', label: 'Linear (work)', ref: 'https://mcp.linear.app' }])).toEqual([
            { name: 'weather_lookup', label: 'weather_lookup', description: 'Looks up the weather.', source: { kind: 'http', name: 'weather_lookup' } },
            { name: 'linear_create_issue', label: 'create_issue', description: 'Creates an issue.', source: { kind: 'mcp', name: 'Linear (work)' } },
        ])
    })
})
