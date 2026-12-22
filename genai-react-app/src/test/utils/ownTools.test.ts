import { mcpToolName, toOwnToolOptions } from '../../utils/ownTools'
import type { CustomerTool } from '../../services/customerToolsService'
import type { Connector } from '../../services/connectorsService'

const row = (over: Partial<CustomerTool>): CustomerTool => ({
    name: 'tool',
    description: 'A tool.',
    parameters: '{}',
    provider: 'http',
    request: '{}',
    credentialRef: '',
    responseTransform: '{}',
    status: 'active',
    version: 1,
    origin: 'manual',
    originRef: '',
    lastDryRunAt: '2026-12-01T00:00:00Z',
    ...over,
})

const connector = (over: Partial<Connector>): Connector => ({
    id: 'conn', kind: 'mcp', label: 'Connector', ref: 'https://mcp.example.com', toolCount: 1, credentialRef: '', ...over,
})

describe('the own tools the agent editor offers', () => {
    test('an MCP tool is named <connector>_<tool> as the runtime names it', () => {
        expect(mcpToolName('linear', 'create_issue')).toBe('linear_create_issue')
        expect(mcpToolName(' Linear ', 'Create Issue!')).toBe('linear_create_issue')
        expect(mcpToolName('gh', '--list.repos--')).toBe('gh_list_repos')
        expect(mcpToolName('svc', 'x'.repeat(80))).toHaveLength(64)
    })

    test('active HTTP tools by their row name, and each tool an active MCP connector pins, grouped under its label', () => {
        const tools = [
            row({ name: 'weather_lookup', description: 'Looks up the weather.' }),
            row({
                name: 'linear',
                provider: 'mcp',
                description: 'Linear',
                discoveredTools: JSON.stringify([
                    { name: 'create_issue', description: 'Creates an issue.', inputSchema: { type: 'object' } },
                    { name: 'list-teams', inputSchema: { type: 'object' } },
                    { name: '  ' },
                ]),
            }),
        ]
        const connectors = [connector({ id: 'linear', label: 'Linear (work)' })]

        expect(toOwnToolOptions(tools, connectors)).toEqual([
            { name: 'weather_lookup', label: 'weather_lookup', description: 'Looks up the weather.', source: { kind: 'http', name: 'weather_lookup' } },
            { name: 'linear_create_issue', label: 'create_issue', description: 'Creates an issue.', source: { kind: 'mcp', name: 'Linear (work)' } },
            { name: 'linear_list_teams', label: 'list-teams', source: { kind: 'mcp', name: 'Linear (work)' } },
        ])
    })

    test('draft and disabled tools never run, so they are not offered', () => {
        const tools = [
            row({ name: 'drafted', status: 'draft' }),
            row({ name: 'off', status: 'disabled' }),
            row({ name: 'server', provider: 'mcp', status: 'disabled', discoveredTools: JSON.stringify([{ name: 'ping' }]) }),
        ]
        expect(toOwnToolOptions(tools, [])).toEqual([])
    })

    test('an imported OpenAPI tool is labelled by its spec, and a connector without a label or manifest falls back', () => {
        const tools = [
            row({ name: 'get_pet', origin: 'openapi', originRef: 'https://petstore.example.com/openapi.json' }),
            row({ name: 'unlabelled', provider: 'mcp', discoveredTools: JSON.stringify([{ name: 'go' }]) }),
            row({ name: 'unapproved', provider: 'mcp', discoveredTools: '' }),
            row({ name: 'broken', provider: 'mcp', discoveredTools: '{not json' }),
        ]
        const connectors = [connector({ id: 'petstore-example-com', kind: 'openapi', label: 'petstore.example.com', ref: 'https://petstore.example.com/openapi.json' })]

        expect(toOwnToolOptions(tools, connectors).map(tool => [tool.name, tool.source?.name])).toEqual([
            ['get_pet', 'petstore.example.com'],
            ['unlabelled_go', 'unlabelled'],
        ])
    })

    test('a name a built-in switch already turns on, or one seen before, is offered once', () => {
        const tools = [
            row({ name: 'web_search' }),
            row({ name: 'dup', provider: 'mcp', discoveredTools: JSON.stringify([{ name: 'a b' }, { name: 'a_b' }]) }),
        ]
        expect(toOwnToolOptions(tools, []).map(tool => tool.name)).toEqual(['dup_a_b'])
    })
})
