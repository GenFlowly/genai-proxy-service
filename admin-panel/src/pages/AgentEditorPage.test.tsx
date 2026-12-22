import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { adminRoutes, codingAgent, titleAgent } from '../test/fixtures'
import { callsTo, failure, mockApi, MockRequest, MockRoute, pending } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

/** A System agent the editor finds valid: one step that ends the run, at v3. */
const systemAgent = {
    ...titleAgent,
    graphId: 'GRPSYS',
    name: 'Title maker',
    isSystem: true,
    version: 3,
    edges: JSON.stringify({ edges: [{ from: 'n1', to: '__end__' }], conditional_edges: [] }),
}

/** One of the admin account's own agents (an import). */
const ownAgent = { ...systemAgent, graphId: 'GRPOWN', name: 'My import', isSystem: false, version: 1 }

const AGENT = '/api/v1/agents/GRPSYS'
const CODER = '/api/v1/agents/GRPCODE'
const ADMIN_AGENT = '/api/v1/admin/agents/GRPSYS'
const STREAM = '/api/v1/generate-text-stream'

const noDraft = (publishedVersion: number) => ({ body: { publishedVersion, draft: null, snapshot: null } })
const check = { body: { valid: true, issues: [], readableKeys: { n1: [{ key: 'original_query', label: 'Prompt', sourceType: 'BUILTIN' }] } } }
const helpers = {
    body: {
        helpers: [
            { id: 'HLP_GENERAL', name: 'general', description: 'Does one task.', tools: [], builtIn: true, usedBy: [] },
            { id: 'HLP_SYS', name: 'fact checker', description: 'Checks one claim.', tools: ['web_search'], builtIn: false, usedBy: [] },
        ],
    },
}

/** The draft the admin saves: echoed back at the next rev. */
function draftSaved({ body }: MockRequest) {
    const req = body as { baseVersion: number; rev: number | null; snapshot: unknown }
    return { body: { publishedVersion: 3, draft: { baseVersion: req.baseVersion, rev: (req.rev ?? 0) + 1, updatedAt: '2026-12-22T09:00:00Z' }, snapshot: req.snapshot } }
}

function routes(overrides: Record<string, MockRoute> = {}): Record<string, MockRoute> {
    return {
        ...adminRoutes(),
        'GET /api/v1/agents': { body: { agents: [systemAgent, codingAgent] } },
        [`GET ${AGENT}`]: { body: systemAgent },
        [`GET ${CODER}`]: { body: { ...codingAgent, isSystem: true, version: 1 } },
        [`GET ${ADMIN_AGENT}/draft`]: noDraft(3),
        'GET /api/v1/admin/agents/GRPCODE/draft': noDraft(1),
        'GET /api/v1/admin/agents/GRPDEFAULT/draft': noDraft(1),
        [`PUT ${ADMIN_AGENT}/draft`]: draftSaved,
        'GET /api/v1/admin/helpers': helpers,
        [`GET ${AGENT}/validation`]: check,
        'GET /api/v1/agents/GRPCODE/validation': check,
        'GET /api/v1/agents/GRPDEFAULT/validation': check,
        'POST /api/v1/agents/check': check,
        [`GET ${AGENT}/test-runs`]: { body: { runs: [] } },
        'GET /api/v1/agents/GRPCODE/test-runs': { body: { runs: [] } },
        'GET /api/v1/agents/GRPDEFAULT/test-runs': { body: { runs: [] } },
        ...overrides,
    }
}

const optionLabels = (select: HTMLElement) => within(select).getAllByRole('option').map((option) => option.textContent)

describe('the agent editor', () => {
    beforeEach(() => {
        clearEtagCache()
        localStorage.clear()
    })

    it('saves an edit of a System agent to the admin’s draft and commits it with a message', async () => {
        let committed = false
        const fetchMock = mockApi(routes({
            [`POST ${ADMIN_AGENT}/commit`]: () => {
                committed = true
                return { body: { version: 4 } }
            },
            [`GET ${AGENT}`]: () => ({ body: committed ? { ...systemAgent, name: 'Title maker v2', version: 4 } : systemAgent }),
        }))
        const { user } = renderApp('/default-agents/agent/GRPSYS')

        expect(await screen.findByTestId('agent-editor-system-note')).toHaveTextContent('your edits save to your own draft')
        const name = await screen.findByTestId('agent-editor-name')
        expect(name).toHaveValue('Title maker')
        expect(screen.queryByTestId('agent-editor-save')).not.toBeInTheDocument()

        await user.clear(name)
        await user.type(name, 'Title maker v2')
        await user.click(screen.getByTestId('agent-editor-commit'))
        await user.type(screen.getByTestId('agent-editor-commit-message'), 'Shorter titles')
        await user.click(screen.getByTestId('agent-editor-commit-confirm'))

        expect(await screen.findByText('Title maker v2 v4 committed. What runs it picks it up within a minute.')).toBeInTheDocument()
        const saved = callsTo(fetchMock, 'PUT', `${ADMIN_AGENT}/draft`)
        const last = saved[saved.length - 1].body as { baseVersion: number; snapshot: { name: string; category: string } }
        expect(last.baseVersion).toBe(3)
        expect(last.snapshot.name).toBe('Title maker v2')
        expect(last.snapshot.category).toBe('TITLE_CREATOR')
        expect(callsTo(fetchMock, 'POST', `${ADMIN_AGENT}/commit`).map((call) => call.body)).toEqual([{ rev: saved.length, message: 'Shorter titles' }])
        expect(callsTo(fetchMock, 'PUT', AGENT)).toHaveLength(0)
        await waitFor(() => expect(screen.getByTestId('breadcrumbs')).toHaveTextContent('Title maker v2'))
    })

    it('opens on the admin’s saved draft and keeps saving over it', async () => {
        const snapshot = { ...systemAgent, name: 'Title maker (draft)', category: 'TITLE_CREATOR', layout: null, inputName: null }
        const fetchMock = mockApi(routes({
            [`GET ${ADMIN_AGENT}/draft`]: { body: { publishedVersion: 3, draft: { baseVersion: 3, rev: 2, updatedAt: '2026-12-22T08:00:00Z' }, snapshot } },
        }))
        const { user } = renderApp('/default-agents/agent/GRPSYS')

        const name = await screen.findByTestId('agent-editor-name')
        expect(name).toHaveValue('Title maker (draft)')
        await user.type(name, '!')

        await waitFor(() => expect(callsTo(fetchMock, 'PUT', `${ADMIN_AGENT}/draft`)).toHaveLength(1), { timeout: 3000 })
        const body = callsTo(fetchMock, 'PUT', `${ADMIN_AGENT}/draft`)[0].body as { rev: number; snapshot: { name: string } }
        expect(body.rev).toBe(2)
        expect(body.snapshot.name).toBe('Title maker (draft)!')
    })

    it('says a draft from before the latest commit must be restored or discarded', async () => {
        mockApi(routes({
            [`GET ${ADMIN_AGENT}/draft`]: {
                body: { publishedVersion: 3, draft: { baseVersion: 2, rev: 5, updatedAt: '2026-12-21T08:00:00Z' }, snapshot: { ...systemAgent, name: 'Old draft' } },
            },
        }))
        renderApp('/default-agents/agent/GRPSYS')

        expect(await screen.findByTestId('agent-editor-error')).toHaveTextContent(
            'v3 was committed after your draft started from v2. Restore v3 or discard your draft in History to continue.'
        )
    })

    it('shows a refused commit in the editor with its request id', async () => {
        mockApi(routes({ [`POST ${ADMIN_AGENT}/commit`]: failure('req-commit-409', 409, 'VERSION_DRAFT_CHANGED', 'Your draft was saved elsewhere since. Reload it.') }))
        const { user } = renderApp('/default-agents/agent/GRPSYS')

        await user.type(await screen.findByTestId('agent-editor-name'), '!')
        await user.click(screen.getByTestId('agent-editor-commit'))
        await user.click(screen.getByTestId('agent-editor-commit-confirm'))
        expect(await screen.findByTestId('agent-editor-error')).toHaveTextContent('Your draft was saved elsewhere since. Reload it. · Request ID req-commit-409')
    })

    it('puts a new category into the draft, committed with the steps', async () => {
        const fetchMock = mockApi(routes())
        const { user } = renderApp('/default-agents/agent/GRPSYS')

        await user.selectOptions(await screen.findByTestId('agent-editor-category'), 'MEMORY')
        await waitFor(() => expect(callsTo(fetchMock, 'PUT', `${ADMIN_AGENT}/draft`)).toHaveLength(1), { timeout: 3000 })
        expect((callsTo(fetchMock, 'PUT', `${ADMIN_AGENT}/draft`)[0].body as { snapshot: { category: string } }).snapshot.category).toBe('MEMORY')
        expect(screen.getByTestId('agent-editor-category')).toHaveValue('MEMORY')
        expect(callsTo(fetchMock, 'PUT', AGENT)).toHaveLength(0)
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

    it('reads a System agent’s helpers, check and kept runs, and its draft through the admin API, and saves nothing just by opening it', async () => {
        const fetchMock = mockApi(routes())
        renderApp('/default-agents/agent/GRPSYS')

        await screen.findByTestId('agent-editor-name')
        await waitFor(() => expect(callsTo(fetchMock, 'GET', `${AGENT}/validation`)).toHaveLength(1))
        expect(callsTo(fetchMock, 'GET', '/api/v1/admin/helpers')).toHaveLength(1)
        expect(callsTo(fetchMock, 'GET', '/api/v1/helpers')).toHaveLength(0)
        expect(callsTo(fetchMock, 'GET', `${ADMIN_AGENT}/draft`)).toHaveLength(1)
        await waitFor(() => expect(callsTo(fetchMock, 'GET', `${AGENT}/test-runs`)).toHaveLength(1))
        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/agents/check').length).toBeGreaterThan(0))
        // Opening saves nothing: each draft save is an audited admin change
        await new Promise((resolve) => setTimeout(resolve, 1500))
        expect(callsTo(fetchMock, 'PUT', `${ADMIN_AGENT}/draft`)).toHaveLength(0)
        // System has no tools of its own: the admin account's are never read for a System agent
        expect(callsTo(fetchMock, 'GET', '/api/v1/tools')).toHaveLength(0)
    })

    it('edits one of the admin account’s own agents through its own versioning API, helpers and tools', async () => {
        const fetchMock = mockApi(routes({
            'GET /api/v1/agents/GRPOWN': { body: ownAgent },
            'GET /api/v1/versioning/agents/GRPOWN/draft': noDraft(1),
            'PUT /api/v1/versioning/agents/GRPOWN/draft': draftSaved,
            'GET /api/v1/helpers': helpers,
            'GET /api/v1/agents/GRPOWN/validation': check,
            'GET /api/v1/agents/GRPOWN/test-runs': { body: { runs: [] } },
            'GET /api/v1/tools': { body: { tools: [] } },
            'GET /api/v1/connectors': { body: { connectors: [] } },
        }))
        const { user } = renderApp('/default-agents/agent/GRPOWN')

        await user.type(await screen.findByTestId('agent-editor-name'), '!')
        await waitFor(() => expect(callsTo(fetchMock, 'PUT', '/api/v1/versioning/agents/GRPOWN/draft')).toHaveLength(1), { timeout: 3000 })
        expect(callsTo(fetchMock, 'GET', '/api/v1/helpers')).toHaveLength(1)
        expect(callsTo(fetchMock, 'GET', '/api/v1/admin/helpers')).toHaveLength(0)
        expect(screen.queryByTestId('agent-editor-system-note')).not.toBeInTheDocument()
        expect(callsTo(fetchMock, 'GET', '/api/v1/tools')).toHaveLength(1)
        expect(callsTo(fetchMock, 'GET', '/api/v1/connectors')).toHaveLength(1)
    })

    it('opens History from the editor', async () => {
        mockApi(routes({
            [`GET ${ADMIN_AGENT}/versions`]: { body: { publishedVersion: 3, versions: [], draft: null } },
        }))
        const { user } = renderApp('/default-agents/agent/GRPSYS')

        await user.click(await screen.findByTestId('agent-editor-history'))
        expect(await screen.findByTestId('agent-history-page')).toBeInTheDocument()
    })

    it('tries the agent: the question runs the admin’s draft as a test run on the picked model, and the run is kept', async () => {
        const answer = [
            { t: 'run', v: 'run-1' },
            { t: 'c', v: 'Lisbon trip ideas' },
            { t: 'done', status: 'ok' },
        ].map((frame) => JSON.stringify(frame)).join('\n')
        let streamed = false
        const fetchMock = mockApi(routes({
            [`POST ${STREAM}`]: () => {
                streamed = true
                return { text: answer }
            },
            [`GET ${AGENT}/test-runs`]: () => ({
                body: {
                    runs: streamed ? [{
                        id: '2026-12-22T09:00:00Z#run-1', graphId: 'GRPSYS', question: 'Title for a Lisbon trip chat', version: 3, draft: false,
                        vendor: 'OPENAI', model: 'gpt-5.4-nano', startedAt: '2026-12-22T09:00:00Z', durationMs: 900, status: 'done', costUsd: 0.0001,
                    }] : [],
                },
            }),
        }))
        const { user } = renderApp('/default-agents/agent/GRPSYS')

        expect(await screen.findByTestId('try-it-vendor')).toHaveValue('OPENAI')
        expect(screen.getByTestId('try-it-model-select')).toHaveValue('gpt-5.4-nano')
        await user.type(screen.getByTestId('agent-try-it-prompt'), 'Title for a Lisbon trip chat')
        await user.click(screen.getByTestId('agent-try-it-run'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', STREAM)).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', STREAM)[0].body).toMatchObject({
            agentId: 'GRPSYS',
            testRun: true,
            conversationId: '',
            client: 'ADMIN_PANEL',
            aiConfig: { aiVendor: 'OPENAI', model: 'gpt-5.4-nano' },
            prompt: { prompt: 'Title for a Lisbon trip chat' },
        })
        expect(await screen.findByTestId('agent-try-it-runs')).toHaveTextContent('Run 1')
        await waitFor(() => expect(callsTo(fetchMock, 'GET', `${AGENT}/test-runs`)).toHaveLength(2))
    })

    it('says Try it needs a platform key when no LLM key serves', async () => {
        mockApi(routes({ 'GET /api/v1/admin/system-api-keys?kind=LLM': { body: { kinds: [] } } }))
        renderApp('/default-agents/agent/GRPSYS')

        expect(await screen.findByText('Add an LLM key on the System keys page to try the agent.')).toBeInTheDocument()
        expect(screen.queryByTestId('try-it-vendor')).not.toBeInTheDocument()
    })

    it('opens the conversation default, and offers to publish one when there is none', async () => {
        mockApi(routes())
        const published = renderApp('/default-agents/default-graph')
        expect(await screen.findByTestId('agent-editor-name')).toHaveValue('Agent Loop v3')
        expect(screen.queryByTestId('agent-editor-category')).not.toBeInTheDocument()
        expect(screen.getByTestId('agent-editor-commit')).toBeInTheDocument()
        published.unmount()

        clearEtagCache()
        const fetchMock = mockApi(routes({ 'GET /api/v1/admin/default-graph': { status: 404, body: { error: 'Not published', code: 'AGENT_SYSTEM_DEFAULT_NOT_PUBLISHED' } } }))
        renderApp('/default-agents/default-graph')
        expect(await screen.findByTestId('agent-editor-system-note')).toHaveTextContent('No conversation default is published yet.')
        expect(screen.getByTestId('agent-editor-save')).toBeInTheDocument()
        expect(screen.queryByTestId('agent-editor-commit')).not.toBeInTheDocument()
        expect(screen.getByText('Publish the agent to try it.')).toBeInTheDocument()
        expect(callsTo(fetchMock, 'GET', '/api/v1/admin/helpers')).toHaveLength(1)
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
