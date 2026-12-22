import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { adminRoutes, titleAgent } from '../test/fixtures'
import { callsTo, failure, mockApi, MockRoute } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

const systemAgent = { ...titleAgent, graphId: 'GRPSYS', name: 'Title maker', isSystem: true, version: 3 }
const ADMIN_AGENT = '/api/v1/admin/agents/GRPSYS'

const history = (draft: unknown = null) => ({
    body: {
        publishedVersion: 3,
        versions: [
            { version: 3, createdAt: '2026-12-21T10:00:00Z', authorId: 'CU-ADMIN', authorName: 'nk', reason: 'ADMIN', message: 'Shorter titles' },
            { version: 2, createdAt: '2026-12-20T10:00:00Z', authorId: 'CU-ADMIN', reason: 'ADMIN', details: { restoredFrom: '1' } },
            { version: 1, createdAt: '2026-12-01T10:00:00Z', authorId: 'System', reason: 'SYSTEM' },
        ],
        nextBefore: 1,
        draft,
    },
})

const versionText = (version: number, prompt: string) => ({
    body: { summary: { version, createdAt: '2026-12-01T10:00:00Z', authorId: 'System', reason: 'SYSTEM' }, snapshot: {}, text: `name: Title maker\nsteps:\n  - prompt: ${prompt}\n` },
})

function routes(overrides: Record<string, MockRoute> = {}): Record<string, MockRoute> {
    return {
        ...adminRoutes(),
        'GET /api/v1/agents/GRPSYS': { body: systemAgent },
        [`GET ${ADMIN_AGENT}/versions`]: history(),
        [`GET ${ADMIN_AGENT}/versions/1`]: versionText(1, 'Write a title'),
        [`GET ${ADMIN_AGENT}/versions/3`]: versionText(3, 'Write a short title'),
        [`GET ${ADMIN_AGENT}/draft`]: { body: { publishedVersion: 3, draft: null, snapshot: null } },
        'GET /api/v1/admin/helpers': { body: { helpers: [] } },
        'GET /api/v1/agents/GRPSYS/validation': { body: { valid: true, issues: [], readableKeys: {} } },
        'POST /api/v1/agents/check': { body: { valid: true, issues: [], readableKeys: {} } },
        'GET /api/v1/agents/GRPSYS/test-runs': { body: { runs: [] } },
        ...overrides,
    }
}

describe('an agent’s history', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('lists the versions newest first with why, who and the commit message', async () => {
        mockApi(routes())
        renderApp('/default-agents/agent/GRPSYS/history')

        const v3 = await screen.findByTestId('agent-history-v3')
        expect(v3).toHaveTextContent('Changed by an admin')
        expect(v3).toHaveTextContent('v3 · published')
        expect(v3).toHaveTextContent('By nk')
        expect(v3).toHaveTextContent('“Shorter titles”')
        expect(screen.getByTestId('agent-history-v2')).toHaveTextContent('An admin restored v1')
        expect(screen.getByTestId('agent-history-v1')).toHaveTextContent('Published by the system')
        expect(screen.getByTestId('agent-history-v1')).toHaveTextContent('By System')
        expect(within(v3).queryByTestId('agent-history-restore-3')).not.toBeInTheDocument()
        expect(screen.getByTestId('breadcrumbs')).toHaveTextContent('Title maker')
    })

    it('pages to older versions', async () => {
        const fetchMock = mockApi(routes({
            [`GET ${ADMIN_AGENT}/versions?limit=50&before=1`]: {
                body: { publishedVersion: 3, versions: [{ version: 0, createdAt: '2026-11-01T10:00:00Z', authorId: 'System', reason: 'BASELINE' }], nextBefore: null },
            },
        }))
        const { user } = renderApp('/default-agents/agent/GRPSYS/history')

        await user.click(await screen.findByTestId('agent-history-more'))
        expect(await screen.findByTestId('agent-history-v0')).toHaveTextContent('Before history was kept')
        expect(callsTo(fetchMock, 'GET', `${ADMIN_AGENT}/versions`).map((call) => call.url.search)).toEqual(['?limit=50', '?limit=50&before=1'])
        expect(screen.queryByTestId('agent-history-more')).not.toBeInTheDocument()
    })

    it('compares two versions line by line', async () => {
        mockApi(routes())
        const { user } = renderApp('/default-agents/agent/GRPSYS/history')

        await user.click(await screen.findByTestId('agent-history-pick-3'))
        await user.click(screen.getByTestId('agent-history-pick-1'))
        const compare = await screen.findByTestId('agent-history-compare')
        expect(compare).toHaveTextContent('v1 → v3')
        const diff = await within(compare).findByTestId('agent-history-diff')
        expect(diff.querySelector('del')).toHaveTextContent('-   - prompt: Write a title', { normalizeWhitespace: false })
        expect(diff.querySelector('ins')).toHaveTextContent('+   - prompt: Write a short title', { normalizeWhitespace: false })
    })

    it('restores an old version into the draft and opens the editor on it', async () => {
        const fetchMock = mockApi(routes({
            [`POST ${ADMIN_AGENT}/restore`]: { body: { publishedVersion: 3, draft: { baseVersion: 3, rev: 1, updatedAt: 'now', restoredFrom: 1 }, snapshot: {} } },
        }))
        const { user } = renderApp('/default-agents/agent/GRPSYS/history')

        await user.click(await screen.findByTestId('agent-history-restore-1'))
        const dialog = await screen.findByTestId('confirm-dialog')
        await user.type(within(dialog).getByRole('textbox'), 'RESTORE')
        await user.click(within(dialog).getByRole('button', { name: 'Restore' }))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', `${ADMIN_AGENT}/restore`)).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', `${ADMIN_AGENT}/restore`)[0].body).toEqual({ version: 1, rev: null })
        expect(await screen.findByText('v1 is in your draft. Commit it to publish it.')).toBeInTheDocument()
        expect(await screen.findByTestId('agent-editor-name')).toBeInTheDocument()
    })

    it('shows the admin’s draft and discards it', async () => {
        let discarded = false
        const fetchMock = mockApi(routes({
            [`GET ${ADMIN_AGENT}/versions`]: () => history(discarded ? null : { baseVersion: 3, rev: 4, updatedAt: '2026-12-22T08:00:00Z' }),
            [`DELETE ${ADMIN_AGENT}/draft`]: () => {
                discarded = true
                return { body: { publishedVersion: 3, draft: null, snapshot: null } }
            },
        }))
        const { user } = renderApp('/default-agents/agent/GRPSYS/history')

        expect(await screen.findByTestId('agent-history-draft')).toHaveTextContent('You have a draft from v3 that isn’t committed yet.')
        expect(screen.getByTestId('agent-history-restore-3')).toBeInTheDocument()
        await user.click(screen.getByTestId('agent-history-discard'))
        const dialog = await screen.findByTestId('confirm-dialog')
        await user.type(within(dialog).getByRole('textbox'), 'DISCARD')
        await user.click(within(dialog).getByRole('button', { name: 'Discard draft' }))

        await waitFor(() => expect(callsTo(fetchMock, 'DELETE', `${ADMIN_AGENT}/draft`)).toHaveLength(1))
        expect(callsTo(fetchMock, 'DELETE', `${ADMIN_AGENT}/draft`)[0].url.search).toBe('?rev=4')
        await waitFor(() => expect(screen.queryByTestId('agent-history-draft')).not.toBeInTheDocument())
    })

    it('shows a failed read with its request id', async () => {
        mockApi(routes({ [`GET ${ADMIN_AGENT}/versions`]: failure('req-history-500') }))
        renderApp('/default-agents/agent/GRPSYS/history')

        const error = await screen.findByTestId('state-error')
        expect(error).toHaveTextContent('The history could not be loaded')
        expect(error).toHaveTextContent('Request ID req-history-500')
    })
})
