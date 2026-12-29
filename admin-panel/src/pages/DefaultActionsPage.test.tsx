import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { shortDate } from '../lib/format'
import { adminRoutes, codingAgent, titleAgent } from '../test/fixtures'
import { callsTo, failure, mockApi, MockRoute, pending } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

const memoryAgent = {
    ...titleAgent,
    graphId: 'GRPMEMORY',
    name: 'Memory extractor',
    category: 'MEMORY',
}

const loopAgent = {
    ...titleAgent,
    graphId: 'GRPLOOP',
    name: 'Research loop',
    nodes: [{ nodeId: 'n1', nodeType: 'MEMORY', name: 'Memory', config: '{}' }],
}

const mapEntries = {
    entries: [
        {
            requestType: 'CONVERSATION_TITLE',
            displayName: 'Conversation Title Generation',
            templateVariables: ['{{content}}'],
            effectiveSource: 'DDB',
            ddbEntry: { scope: 'SYSTEM', requestType: 'CONVERSATION_TITLE', mapKey: 'title', graphId: 'GRPTITLE', enabled: true, updatedBy: 'alex@genflowly.com', updatedAt: '2026-11-28T10:00:00Z' },
        },
        {
            requestType: 'MEMORY_EXTRACTION',
            displayName: 'Learn about User',
            templateVariables: ['{{existingMemories}}', '{{sourceType}}', '{{content}}'],
            effectiveSource: 'UNRESOLVED',
            ddbEntry: { scope: 'SYSTEM', requestType: 'MEMORY_EXTRACTION', mapKey: 'memory', graphId: 'GRPMEMORY', enabled: false, updatedBy: 'alex@genflowly.com', updatedAt: '2026-12-12T09:00:00Z' },
        },
        { requestType: 'INSTRUCTION_PERSONA', displayName: 'Instruction Persona Creation', templateVariables: ['{{instructionText}}'], effectiveSource: 'UNRESOLVED' },
        // What the server still lists though no app has notes.
        {
            requestType: 'NOTE_TITLE',
            displayName: 'Note Title Generation',
            templateVariables: ['{{content}}'],
            effectiveSource: 'DDB',
            ddbEntry: { scope: 'SYSTEM', requestType: 'NOTE_TITLE', mapKey: 'title', graphId: 'GRPTITLE', enabled: true },
        },
    ],
}

function routes(overrides: Record<string, MockRoute> = {}): Record<string, MockRoute> {
    return {
        ...adminRoutes(),
        'GET /api/v1/agents': { body: { agents: [titleAgent, memoryAgent, loopAgent] } },
        'GET /api/v1/admin/request-agent-map': { body: mapEntries },
        ...overrides,
    }
}

const card = (requestType: string) => screen.getByTestId(`action-card-${requestType}`)

describe('the Default actions page', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('shows each action with its agent, variables, who mapped it and when', async () => {
        mockApi(routes())
        renderApp('/mappings')

        expect(await screen.findByRole('heading', { level: 1, name: 'Default actions' })).toBeInTheDocument()
        const title = await screen.findByTestId('action-card-CONVERSATION_TITLE')
        expect(title).toHaveTextContent('Mapped')
        expect(title).toHaveTextContent('Title maker')
        expect(title).toHaveTextContent('Variables{{content}}')
        expect(title).toHaveTextContent(`alex@genflowly.com · ${shortDate('2026-11-28T10:00:00Z')}`)
        expect(within(title).getByTestId('action-disable-CONVERSATION_TITLE')).toBeInTheDocument()

        expect(card('MEMORY_EXTRACTION')).toHaveTextContent('Disabled · action off')
        expect(card('MEMORY_EXTRACTION')).toHaveTextContent('Memory extractor')
        expect(within(card('MEMORY_EXTRACTION')).getByTestId('action-remap-MEMORY_EXTRACTION')).toHaveTextContent('Map agent')
        expect(within(card('MEMORY_EXTRACTION')).queryByTestId('action-disable-MEMORY_EXTRACTION')).not.toBeInTheDocument()
        expect(card('INSTRUCTION_PERSONA')).toHaveTextContent('No agent · action off')

        const page = screen.getByTestId('default-actions-page')
        expect(page).toHaveTextContent('1 of 3 mapped')
        expect(page).not.toHaveTextContent(/note/i)
        expect(page).toHaveTextContent('2 off')
        expect(screen.getByTestId('action-card-conversation-default')).toHaveTextContent('Agent Loop v3')
    })

    it('opens the inline form with the mapped agent, offers only one-step agents, and cancels', async () => {
        mockApi(routes())
        const { user } = renderApp('/mappings')

        await user.click(await screen.findByTestId('action-remap-CONVERSATION_TITLE'))
        const form = screen.getByTestId('action-form-CONVERSATION_TITLE')
        expect(within(form).getByTestId('action-agent-CONVERSATION_TITLE')).toHaveValue('GRPTITLE')
        expect(within(form).getByRole('option', { name: 'Memory extractor' })).toBeInTheDocument()
        expect(within(form).queryByRole('option', { name: 'Research loop' })).not.toBeInTheDocument()
        expect(within(form).getByTestId('action-enabled-CONVERSATION_TITLE')).toHaveAttribute('aria-checked', 'true')

        await user.click(screen.getByTestId('action-cancel-CONVERSATION_TITLE'))
        expect(screen.queryByTestId('action-form-CONVERSATION_TITLE')).not.toBeInTheDocument()
    })

    it('saves a remap and says when it takes effect', async () => {
        const fetchMock = mockApi(routes({ 'PUT /api/v1/admin/request-agent-map/MEMORY_EXTRACTION': { body: { status: 'success' } } }))
        const { user } = renderApp('/mappings')

        await user.click(await screen.findByTestId('action-remap-MEMORY_EXTRACTION'))
        expect(screen.getByTestId('action-enabled-MEMORY_EXTRACTION')).toHaveAttribute('aria-checked', 'false')
        await user.selectOptions(screen.getByTestId('action-agent-MEMORY_EXTRACTION'), 'GRPTITLE')
        await user.click(screen.getByTestId('action-enabled-MEMORY_EXTRACTION'))
        await user.click(screen.getByTestId('action-save-MEMORY_EXTRACTION'))

        await waitFor(() => expect(callsTo(fetchMock, 'PUT', '/api/v1/admin/request-agent-map/MEMORY_EXTRACTION')).toHaveLength(1))
        expect(callsTo(fetchMock, 'PUT', '/api/v1/admin/request-agent-map/MEMORY_EXTRACTION')[0].body).toEqual({ graphId: 'GRPTITLE', enabled: true })
        expect(await screen.findByText('Mapping saved. Every instance picks it up within a minute.')).toBeInTheDocument()
        expect(screen.queryByTestId('action-form-MEMORY_EXTRACTION')).not.toBeInTheDocument()
        expect(callsTo(fetchMock, 'GET', '/api/v1/admin/request-agent-map').length).toBeGreaterThan(1)
    })

    it('keeps Save off until an agent is picked, and shows a refused save with its request id', async () => {
        mockApi(routes({ 'PUT /api/v1/admin/request-agent-map/INSTRUCTION_PERSONA': failure('req-map-400', 400, 'ADMIN_REQUEST_TYPE_UNKNOWN', 'Unknown') }))
        const { user } = renderApp('/mappings')

        await user.click(await screen.findByTestId('action-remap-INSTRUCTION_PERSONA'))
        expect(screen.getByTestId('action-save-INSTRUCTION_PERSONA')).toBeDisabled()
        await user.selectOptions(screen.getByTestId('action-agent-INSTRUCTION_PERSONA'), 'GRPTITLE')
        await user.click(screen.getByTestId('action-save-INSTRUCTION_PERSONA'))
        expect(await screen.findByText(/Request ID req-map-400$/)).toBeInTheDocument()
        expect(screen.getByTestId('action-form-INSTRUCTION_PERSONA')).toBeInTheDocument()
    })

    it('shows the server’s refusal when a Code agent is picked for an action', async () => {
        const refusal = "A Code agent can't do this job. Pick an agent without a Coding agent step."
        const fetchMock = mockApi(routes({
            'GET /api/v1/agents': { body: { agents: [titleAgent, codingAgent] } },
            'PUT /api/v1/admin/request-agent-map/INSTRUCTION_PERSONA': failure('req-code-400', 400, 'AGENT_CATEGORY_CODE_NOT_MAPPABLE', refusal),
        }))
        const { user } = renderApp('/mappings')

        await user.click(await screen.findByTestId('action-remap-INSTRUCTION_PERSONA'))
        await user.selectOptions(screen.getByTestId('action-agent-INSTRUCTION_PERSONA'), 'GRPCODE')
        await user.click(screen.getByTestId('action-save-INSTRUCTION_PERSONA'))

        await waitFor(() => expect(callsTo(fetchMock, 'PUT', '/api/v1/admin/request-agent-map/INSTRUCTION_PERSONA')).toHaveLength(1))
        expect(await screen.findByText(`${refusal} · Request ID req-code-400`)).toBeInTheDocument()
        expect(screen.getByTestId('action-form-INSTRUCTION_PERSONA')).toBeInTheDocument()
        expect(card('INSTRUCTION_PERSONA')).toHaveTextContent('No agent · action off')
    })

    it('disables an action only after DISABLE is typed', async () => {
        const fetchMock = mockApi(routes({ 'DELETE /api/v1/admin/request-agent-map/CONVERSATION_TITLE': { body: { status: 'success' } } }))
        const { user } = renderApp('/mappings')

        await user.click(await screen.findByTestId('action-disable-CONVERSATION_TITLE'))
        expect(screen.getByTestId('confirm-dialog')).toHaveTextContent('There is no fallback.')
        await user.click(screen.getByTestId('confirm-dialog-cancel'))
        expect(callsTo(fetchMock, 'DELETE', '/api/v1/admin/request-agent-map/CONVERSATION_TITLE')).toHaveLength(0)
    })

    it('opens the conversation default agent in the editor', async () => {
        mockApi(routes())
        const { user } = renderApp('/mappings')

        await user.click(await screen.findByTestId('action-open-default-graph'))
        await waitFor(() => expect(screen.getByTestId('breadcrumbs')).toHaveTextContent('Agent Loop v3'))
    })

    it('shows the actions in flight and a failed read with its request id', async () => {
        mockApi(routes({ 'GET /api/v1/admin/request-agent-map': pending }))
        const loading = renderApp('/mappings')
        expect(await screen.findByTestId('state-loading')).toHaveTextContent('Loading the default actions…')
        loading.unmount()

        clearEtagCache()
        mockApi(routes({ 'GET /api/v1/admin/request-agent-map': failure('req-map-500') }))
        renderApp('/mappings')
        const error = await screen.findByTestId('state-error')
        expect(error).toHaveTextContent('The default actions could not be loaded')
        expect(error).toHaveTextContent('Request ID req-map-500')
    })

    it('stacks the form on a phone', async () => {
        mockApi(routes())
        const { user } = renderApp('/mappings', { phone: true })

        await waitFor(() => expect(screen.getByTestId('mobile-header-subtitle')).toHaveTextContent('Agents · 1 of 3 mapped'))
        expect(card('MEMORY_EXTRACTION')).toHaveTextContent('Off')
        await user.click(screen.getByTestId('action-remap-MEMORY_EXTRACTION'))
        expect(screen.getByTestId('action-save-MEMORY_EXTRACTION')).toBeInTheDocument()
        expect(screen.queryByTestId('action-open-default-graph')).not.toBeInTheDocument()
    })
})
