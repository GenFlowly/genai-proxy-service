import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { adminRoutes, codingAgent, titleAgent } from '../test/fixtures'
import { callsTo, failure, mockApi, MockRoute, pending } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

/** The conversation default with a memory step and an agent step that loops over tools. */
const loopGraph = {
    graphId: 'GRPLOOP',
    name: 'Agent Loop v3',
    isDefault: true,
    isSystem: true,
    entryPoint: 'mem',
    maxIterations: 8,
    edges: JSON.stringify({
        edges: [{ from: 'mem', to: 'agent' }, { from: 'tools', to: 'agent' }],
        conditional_edges: [{ from: 'agent', condition_key: 'tool_calls', condition_type: 'tool_route', routes: { builtin: 'tools', none: '__end__' } }],
    }),
    layout: '{"positions":{}}',
    category: 'CONVERSATION',
    nodes: [
        { nodeId: 'mem', nodeType: 'MEMORY', name: 'Memory', config: '{}' },
        { nodeId: 'agent', nodeType: 'GENERATION', name: 'Agent', config: '{}' },
        { nodeId: 'tools', nodeType: 'TOOL_EXECUTOR', name: 'Tools', config: JSON.stringify({ tools: ['search_knowledge_base', 'web_search'] }) },
    ],
    createdAt: '2026-12-12T10:00:00Z',
    updatedAt: '2026-12-12T10:00:00Z',
}

const systemTitleAgent = { ...titleAgent, graphId: 'GRPSYSTITLE', name: 'TitleCreatorDefaultAgent', isSystem: true }

function routes(overrides: Record<string, MockRoute> = {}): Record<string, MockRoute> {
    return {
        ...adminRoutes(),
        'GET /api/v1/agents': { body: { agents: [loopGraph, titleAgent, systemTitleAgent] } },
        'GET /api/v1/admin/default-graph': { body: loopGraph },
        ...overrides,
    }
}

const tile = (graphId: string) => screen.getByTestId(`agent-tile-${graphId}`)

describe('the Agents page', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('draws a tile per agent, the conversation default first and selected, its details in the dock', async () => {
        mockApi(routes())
        renderApp('/default-agents')

        const subBar = await screen.findByTestId('agents-sub-bar')
        expect(subBar).toHaveTextContent('AgentsSystem agents')
        await waitFor(() => expect(within(subBar).getByTestId('agents-sub-bar-count')).toHaveTextContent('3'))

        const loop = tile('GRPLOOP')
        expect(loop).toHaveAttribute('data-selected', 'true')
        expect(loop).toHaveTextContent('Conversation default')
        expect(within(loop).getByTestId('agent-tile-path')).toHaveTextContent('MemoryAgentEnd')
        expect(within(loop).getByTestId('agent-tile-loop')).toBeInTheDocument()
        expect(loop).toHaveTextContent('Created by: System·max 8 rounds')

        const title = tile('GRPTITLE')
        expect(title).toHaveTextContent('Conversation Title Generation')
        expect(title).toHaveTextContent('Title creator')
        expect(title).toHaveTextContent('Created by: Admin account·text · platform default')
        expect(tile('GRPSYSTITLE')).toHaveTextContent('Unassigned')

        const details = within(screen.getByTestId('admin-dock')).getByTestId('agent-details')
        expect(details).toHaveTextContent('ServesConversation default')
        expect(details).toHaveTextContent('StepsMemory, Agent with tools')
        expect(details).toHaveTextContent('Toolssearch_knowledge_base, web_search')
        expect(screen.getByTestId('agent-delete-note')).toHaveTextContent('The conversation default cannot be deleted.')
        expect(screen.queryByTestId('agent-edit-settings')).not.toBeInTheDocument()
    })

    it('shows a coding agent as Code on its tile and in the dock', async () => {
        mockApi(routes({ 'GET /api/v1/agents': { body: { agents: [loopGraph, codingAgent] } } }))
        const { user } = renderApp('/default-agents')

        const coder = await screen.findByTestId('agent-tile-GRPCODE')
        expect(coder).toHaveTextContent('Code')
        expect(coder).not.toHaveTextContent('Conversation')
        await user.click(coder)
        expect(screen.getByTestId('agent-details')).toHaveTextContent('CategoryCode')
    })

    it('keeps a long name on one line with its full name as the tooltip', async () => {
        mockApi(routes())
        renderApp('/default-agents')

        const name = within(await screen.findByTestId('agent-tile-GRPSYSTITLE')).getByRole('button', { name: 'TitleCreatorDefaultAgent' })
        expect(name).toHaveAttribute('title', 'TitleCreatorDefaultAgent')
    })

    it('selects a tile, and opens the selected agent in the editor', async () => {
        mockApi(routes())
        const { user } = renderApp('/default-agents')

        await user.click(await screen.findByTestId('agent-tile-GRPTITLE'))
        expect(tile('GRPTITLE')).toHaveAttribute('data-selected', 'true')
        expect(screen.getByTestId('agent-details')).toHaveTextContent('ServesConversation Title Generation')
        expect(screen.getByTestId('agent-delete')).toBeInTheDocument()

        await user.click(screen.getByTestId('agent-open-editor'))
        expect(await screen.findByTestId('agent-editor')).toBeInTheDocument()
        await waitFor(() => expect(screen.getByTestId('breadcrumbs')).toHaveTextContent('Title maker'))
    })

    it('says a System agent cannot be deleted here', async () => {
        mockApi(routes())
        const { user } = renderApp('/default-agents')

        await user.click(await screen.findByTestId('agent-tile-GRPSYSTITLE'))
        expect(screen.queryByTestId('agent-delete')).not.toBeInTheDocument()
        expect(screen.getByTestId('agent-delete-note')).toHaveTextContent('Agents the System published cannot be deleted here.')
    })

    it('edits a one-step agent’s settings in place', async () => {
        const fetchMock = mockApi(routes({ 'PUT /api/v1/agents/GRPTITLE': { body: { ...titleAgent, name: 'Title maker v2' } } }))
        const { user } = renderApp('/default-agents')

        await user.click(await screen.findByTestId('agent-tile-GRPTITLE'))
        await user.click(screen.getByTestId('agent-edit-settings'))
        const form = screen.getByTestId('agent-form')
        expect(within(form).getByTestId('agent-form-instruction')).toHaveValue('INS1')
        expect(within(form).getByTestId('agent-form-input')).toHaveValue('{{prompt}}')
        await user.clear(within(form).getByTestId('agent-form-name'))
        await user.type(within(form).getByTestId('agent-form-name'), 'Title maker v2')
        await user.selectOptions(within(form).getByTestId('agent-form-output'), 'json')
        await user.click(within(form).getByTestId('agent-form-save'))

        await waitFor(() => expect(callsTo(fetchMock, 'PUT', '/api/v1/agents/GRPTITLE')).toHaveLength(1))
        const body = callsTo(fetchMock, 'PUT', '/api/v1/agents/GRPTITLE')[0].body as { name: string; nodes: { nodeId: string; config: string }[] }
        expect(body.name).toBe('Title maker v2')
        expect(body.nodes[0].nodeId).toBe('n1')
        expect(JSON.parse(body.nodes[0].config)).toEqual({ instruction_id: 'INS1', input_template: '{{prompt}}', output_format: 'json' })
        expect(await screen.findByText('Title maker v2 saved. Actions that run it pick it up within a minute.')).toBeInTheDocument()
        expect(screen.queryByTestId('agent-form')).not.toBeInTheDocument()
    })

    it('creates a new one-step agent from the sub-bar and selects it', async () => {
        const created = { ...titleAgent, graphId: 'GRPNEW', name: 'Persona maker', category: 'INSTRUCTIONS' }
        let agents = [loopGraph, titleAgent]
        const fetchMock = mockApi(routes({
            'GET /api/v1/agents': () => ({ body: { agents } }),
            'POST /api/v1/agents': () => {
                agents = [...agents, created]
                return { status: 201, body: created }
            },
        }))
        const { user } = renderApp('/default-agents')

        await user.click(await screen.findByTestId('agents-new'))
        const form = screen.getByTestId('agent-form')
        expect(within(form).getByTestId('agent-form-save')).toBeDisabled()
        // A one-step agent has no Coding agent step, so Code is never a choice
        const category = within(form).getByTestId('agent-form-category')
        expect(within(category).getByRole('option', { name: 'Conversation' })).toBeInTheDocument()
        expect(within(category).queryByRole('option', { name: 'Code' })).not.toBeInTheDocument()
        await user.type(within(form).getByTestId('agent-form-name'), 'Persona maker')
        await user.selectOptions(within(form).getByTestId('agent-form-category'), 'INSTRUCTIONS')
        await user.selectOptions(within(form).getByTestId('agent-form-instruction'), 'INS1')
        await user.type(within(form).getByTestId('agent-form-input'), '{{{{instructionText}}')
        await user.click(within(form).getByTestId('agent-form-save'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/agents')).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', '/api/v1/agents')[0].body).toEqual({
            name: 'Persona maker',
            category: 'INSTRUCTIONS',
            instructionId: 'INS1',
            outputFormat: 'text',
            modelPreference: null,
            thinkingLevel: null,
            inputTemplate: '{{instructionText}}',
        })
        expect(await screen.findByText('Persona maker created. Map it to an action on Default actions.')).toBeInTheDocument()
        await waitFor(() => expect(tile('GRPNEW')).toHaveAttribute('data-selected', 'true'))
    })

    it('publishes a copy of an agent with its steps and routes', async () => {
        const fetchMock = mockApi(routes({ 'POST /api/v1/agents/graph': { body: { ...loopGraph, graphId: 'GRPCOPY', name: 'Agent Loop v3 copy', isDefault: false, isSystem: false } } }))
        const { user } = renderApp('/default-agents')

        await user.click(await screen.findByTestId('agent-publish-copy'))
        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/agents/graph')).toHaveLength(1))
        const body = callsTo(fetchMock, 'POST', '/api/v1/agents/graph')[0].body as Record<string, unknown>
        expect(body).toMatchObject({
            name: 'Agent Loop v3 copy',
            isDefault: false,
            entryPoint: 'mem',
            edges: loopGraph.edges,
            maxIterations: 8,
            category: 'CONVERSATION',
        })
        expect((body.nodes as { tempId: string }[]).map((node) => node.tempId)).toEqual(['mem', 'agent', 'tools'])
        expect(await screen.findByText('Published “Agent Loop v3 copy”. Edit it, or map it on Default actions.')).toBeInTheDocument()
    })

    it('shows a refused copy with its request id', async () => {
        mockApi(routes({ 'POST /api/v1/agents/graph': failure('req-copy-400', 400, 'INVALID_REQUEST', 'Invalid') }))
        const { user } = renderApp('/default-agents')

        await user.click(await screen.findByTestId('agent-publish-copy'))
        expect(await screen.findByText('Invalid request · Request ID req-copy-400')).toBeInTheDocument()
    })

    it('shows the agents in flight, a failed read with its request id, and an empty list', async () => {
        mockApi(routes({ 'GET /api/v1/agents': pending }))
        const loading = renderApp('/default-agents')
        expect(await screen.findByTestId('state-loading')).toHaveTextContent('Loading agents…')
        loading.unmount()

        clearEtagCache()
        mockApi(routes({ 'GET /api/v1/agents': failure('req-agents-500') }))
        const failed = renderApp('/default-agents')
        expect(await screen.findByTestId('state-error')).toHaveTextContent('The agents could not be loadedInternal server error · Request ID req-agents-500')
        expect(screen.getByTestId('admin-dock')).not.toBeVisible()
        failed.unmount()

        clearEtagCache()
        mockApi(routes({
            'GET /api/v1/agents': { body: { agents: [] } },
            'GET /api/v1/admin/default-graph': { status: 404, body: { error: 'Not published', code: 'AGENT_SYSTEM_DEFAULT_NOT_PUBLISHED' } },
        }))
        renderApp('/default-agents')
        expect(await screen.findByTestId('state-empty')).toHaveTextContent('No agents yet')
    })

    it('stacks collapsed tiles on a phone and opens one on a tap, without the dock', async () => {
        mockApi(routes())
        const { user } = renderApp('/default-agents', { phone: true })

        await waitFor(() => expect(screen.getByTestId('mobile-header-subtitle')).toHaveTextContent('3 System agents'))
        expect(tile('GRPLOOP')).toHaveAttribute('data-selected', 'true')
        expect(within(tile('GRPTITLE')).queryByTestId('agent-tile-path')).not.toBeInTheDocument()
        expect(tile('GRPTITLE')).toHaveTextContent('Make title › End')
        await user.click(tile('GRPTITLE'))
        expect(within(tile('GRPTITLE')).getByTestId('agent-tile-path')).toBeInTheDocument()
        expect(screen.queryByTestId('agent-details')).not.toBeInTheDocument()
        expect(screen.queryByTestId('agents-sub-bar')).not.toBeInTheDocument()
    })
})
