import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { adminRoutes, codingAgent, titleAgent } from '../test/fixtures'
import { callsTo, failure, mockApi, MockRoute, pending } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

/** A System agent the editor finds valid: one step that ends the run. */
const systemAgent = {
    ...titleAgent,
    graphId: 'GRPSYS',
    name: 'Title maker',
    isSystem: true,
    edges: JSON.stringify({ edges: [{ from: 'n1', to: '__end__' }], conditional_edges: [] }),
}

const AGENT = '/api/v1/agents/GRPSYS'
const CODER = '/api/v1/agents/GRPCODE'

function routes(overrides: Record<string, MockRoute> = {}): Record<string, MockRoute> {
    return {
        ...adminRoutes(),
        'GET /api/v1/agents': { body: { agents: [systemAgent, codingAgent] } },
        [`GET ${AGENT}`]: { body: systemAgent },
        [`GET ${CODER}`]: { body: codingAgent },
        ...overrides,
    }
}

const optionLabels = (select: HTMLElement) => within(select).getAllByRole('option').map((option) => option.textContent)

describe('the agent editor', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('edits a System agent in place and saves only what changed', async () => {
        const fetchMock = mockApi(routes({ [`PUT ${AGENT}`]: ({ body }) => ({ body: { ...systemAgent, ...(body as object) } }) }))
        const { user } = renderApp('/default-agents/agent/GRPSYS')

        expect(await screen.findByTestId('agent-editor-system-note')).toHaveTextContent('A System agent, edited in place')
        const name = await screen.findByTestId('agent-editor-name')
        expect(name).toHaveValue('Title maker')
        expect(screen.getByTestId('agent-editor-save')).toBeDisabled()

        await user.clear(name)
        await user.type(name, 'Title maker v2')
        await user.click(screen.getByTestId('agent-editor-save'))

        await waitFor(() => expect(callsTo(fetchMock, 'PUT', AGENT)).toHaveLength(1))
        // The name, and the canvas layout the editor drew for an agent that had none; no steps or routes
        const body = callsTo(fetchMock, 'PUT', AGENT)[0].body as Record<string, unknown>
        expect(body.name).toBe('Title maker v2')
        expect(Object.keys(body).sort()).toEqual(['layout', 'name'])
        expect(await screen.findByText('Title maker v2 saved. What runs it picks the change up within a minute.')).toBeInTheDocument()
        await waitFor(() => expect(screen.getByTestId('breadcrumbs')).toHaveTextContent('Title maker v2'))
    })

    it('shows a refused save in the editor with its request id', async () => {
        mockApi(routes({ [`PUT ${AGENT}`]: failure('req-save-400', 400, 'INVALID_REQUEST', 'Invalid') }))
        const { user } = renderApp('/default-agents/agent/GRPSYS')

        const name = await screen.findByTestId('agent-editor-name')
        await user.type(name, '!')
        await user.click(screen.getByTestId('agent-editor-save'))
        expect(await screen.findByTestId('agent-editor-error')).toHaveTextContent('Invalid request · Request ID req-save-400')
    })

    it('saves a new category on its own', async () => {
        const fetchMock = mockApi(routes({ [`PUT ${AGENT}`]: { body: { ...systemAgent, category: 'MEMORY' } } }))
        const { user } = renderApp('/default-agents/agent/GRPSYS')

        await user.selectOptions(await screen.findByTestId('agent-editor-category'), 'MEMORY')
        await waitFor(() => expect(callsTo(fetchMock, 'PUT', AGENT)).toHaveLength(1))
        expect(callsTo(fetchMock, 'PUT', AGENT)[0].body).toEqual({ category: 'MEMORY' })
        expect(await screen.findByText('Category set to Memory')).toBeInTheDocument()
        expect(screen.getByTestId('agent-editor-category')).toHaveValue('MEMORY')
    })

    it('shows a coding agent’s category as Code, with nothing else to pick', async () => {
        mockApi(routes())
        renderApp('/default-agents/agent/GRPCODE')

        const select = await screen.findByTestId('agent-editor-category')
        expect(select).toHaveValue('CODE')
        expect(optionLabels(select)).toEqual(['Code'])
    })

    it('never offers Code for an agent without a coding step', async () => {
        mockApi(routes())
        renderApp('/default-agents/agent/GRPSYS')

        const select = await screen.findByTestId('agent-editor-category')
        expect(select).toHaveValue('TITLE_CREATOR')
        expect(optionLabels(select)).toEqual(['Conversation', 'Memory', 'Title creator', 'Instructions'])
    })

    it('shows the server’s refusal of the Code category in the editor', async () => {
        const refusal = 'Only an agent with a Coding agent step can be in the Code category.'
        mockApi(routes({ [`PUT ${CODER}`]: failure('req-code-400', 400, 'AGENT_CATEGORY_CODE_NEEDS_CODING_STEP', refusal) }))
        const { user } = renderApp('/default-agents/agent/GRPCODE')

        await user.type(await screen.findByTestId('agent-editor-name'), '!')
        await user.click(screen.getByTestId('agent-editor-save'))
        expect(await screen.findByTestId('agent-editor-error')).toHaveTextContent(`${refusal} · Request ID req-code-400`)
    })

    it('opens the conversation default, and offers to publish one when there is none', async () => {
        mockApi(routes())
        const published = renderApp('/default-agents/default-graph')
        expect(await screen.findByTestId('agent-editor-name')).toHaveValue('Agent Loop v3')
        expect(screen.queryByTestId('agent-editor-category')).not.toBeInTheDocument()
        published.unmount()

        clearEtagCache()
        mockApi(routes({ 'GET /api/v1/admin/default-graph': { status: 404, body: { error: 'Not published', code: 'AGENT_SYSTEM_DEFAULT_NOT_PUBLISHED' } } }))
        renderApp('/default-agents/default-graph')
        expect(await screen.findByTestId('agent-editor-system-note')).toHaveTextContent('No conversation default is published yet.')
    })

    it('shows the agent in flight and a failed read with its request id', async () => {
        mockApi(routes({ [`GET ${AGENT}`]: pending }))
        const loading = renderApp('/default-agents/agent/GRPSYS')
        expect(await screen.findByTestId('state-loading')).toHaveTextContent('Loading the agent…')
        loading.unmount()

        clearEtagCache()
        mockApi(routes({ [`GET ${AGENT}`]: failure('req-agent-404', 404, 'AGENT_GRAPH_NOT_FOUND', 'Agent not found') }))
        renderApp('/default-agents/agent/GRPSYS')
        const error = await screen.findByTestId('state-error')
        expect(error).toHaveTextContent('The agent GRPSYS could not be loaded')
        expect(error).toHaveTextContent('Request ID req-agent-404')
    })

    it('shows "Desktop screen needed" with the link and the agent’s details on a phone', async () => {
        const fetchMock = mockApi(routes())
        renderApp('/default-agents/agent/GRPSYS', { phone: true })

        const notice = await screen.findByTestId('desktop-only-notice')
        expect(notice).toHaveTextContent('Agents are edited on a desktop-sized screen.')
        expect(within(notice).getByTestId('desktop-only-link')).toHaveValue('localhost:3000/default-agents/agent/GRPSYS')
        expect(await screen.findByTestId('agent-details')).toHaveTextContent('NameTitle maker')
        expect(callsTo(fetchMock, 'GET', AGENT)).toHaveLength(0)
    })
})
