import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { adminRoutes } from '../test/fixtures'
import { callsTo, failure, mockApi, MockRoute, pending } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

const instructions = [
    { id: 'INS1', name: 'Persona creator', version: 2, instruction: 'You are a persona designer.', role: 'OWNER', tags: ['personas'] },
    { id: 'INS2', name: 'Conversation title', version: 1, instruction: 'Give this conversation a title.', role: 'OWNER', category: 'Writing' },
    { id: 'INSOTHER', name: 'Someone else’s', version: 1, instruction: 'Shared with us.', role: 'VIEW' },
]

function routes(overrides: Record<string, MockRoute> = {}): Record<string, MockRoute> {
    return { ...adminRoutes(), 'GET /api/v1/instructions': { body: { instructions } }, ...overrides }
}

describe('the Instructions page', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('counts the parts an instruction places on its tile and in the dock', async () => {
        const withParts = {
            ...instructions[0],
            blocks: [{ type: 'text', text: 'Hi.' }, { type: 'part', partId: 'PRT-1', version: null }, { type: 'part', partId: 'PRT-2', version: 2 }],
        }
        mockApi(routes({ 'GET /api/v1/instructions': { body: { instructions: [withParts, instructions[1]] } } }))
        const { user } = renderApp('/instructions')

        expect(await screen.findByTestId('instruction-tile-INS1')).toHaveTextContent('2 parts')
        expect(screen.getByTestId('instruction-tile-INS2')).not.toHaveTextContent('part')
        await user.click(screen.getByTestId('instruction-tile-INS1'))
        expect(screen.getByTestId('instruction-details')).toHaveTextContent('Parts2')
    })

    it('draws a tile per public instruction this account owns, the first selected in the dock', async () => {
        mockApi(routes())
        renderApp('/instructions')

        const subBar = await screen.findByTestId('instructions-sub-bar')
        expect(subBar).toHaveTextContent('InstructionsPublic instructions')
        await waitFor(() => expect(within(subBar).getByTestId('instructions-sub-bar-count')).toHaveTextContent('2'))
        expect(screen.getByTestId('instruction-tile-INS1')).toHaveTextContent('Public')
        expect(screen.getByTestId('instruction-tile-INS1')).toHaveTextContent('personas')
        expect(screen.queryByTestId('instruction-tile-INSOTHER')).not.toBeInTheDocument()

        // Sorted by name: Conversation title, then Persona creator
        expect(screen.getByTestId('instruction-tile-wrap-INS2')).toHaveAttribute('data-selected', 'true')
        const details = screen.getByTestId('instruction-details')
        expect(details).toHaveTextContent('NameConversation title')
        expect(details).toHaveTextContent('CategoryWriting')
    })

    it('selects a tile, and opens the selected instruction in the editor', async () => {
        mockApi(routes())
        const { user } = renderApp('/instructions')

        await user.click(await screen.findByTestId('instruction-tile-INS1'))
        expect(screen.getByTestId('instruction-details')).toHaveTextContent('Versionv2 · 2 saved')
        await user.click(screen.getByTestId('instruction-open-editor'))
        expect(await screen.findByTestId('instruction-editor')).toBeInTheDocument()
        expect(screen.getByTestId('instruction-version-badge')).toHaveTextContent('v2 · latest')
    })

    it('searches names, text and tags', async () => {
        mockApi(routes())
        const { user } = renderApp('/instructions')

        await user.type(await screen.findByTestId('instructions-search'), 'persona')
        expect(screen.getByTestId('instruction-tile-INS1')).toBeInTheDocument()
        expect(screen.queryByTestId('instruction-tile-INS2')).not.toBeInTheDocument()
        expect(screen.getByTestId('instruction-details')).toHaveTextContent('NamePersona creator')

        await user.type(screen.getByTestId('instructions-search'), 'zzz')
        expect(screen.getByTestId('state-empty')).toHaveTextContent('No instructions match “personazzz”')
    })

    it('deletes an instruction only after DELETE is typed', async () => {
        const fetchMock = mockApi(routes({ 'DELETE /api/v1/instruction/INS2': { body: { status: 'success' } } }))
        const { user } = renderApp('/instructions')

        await user.click(await screen.findByTestId('instruction-delete'))
        expect(await screen.findByRole('heading', { name: 'Delete Conversation title?' })).toBeInTheDocument()
        await user.type(screen.getByTestId('confirm-dialog-input'), 'DELETE')
        await user.click(screen.getByTestId('confirm-dialog-confirm'))
        await waitFor(() => expect(callsTo(fetchMock, 'DELETE', '/api/v1/instruction/INS2')).toHaveLength(1))
        expect(await screen.findByText('Conversation title deleted')).toBeInTheDocument()
    })

    it('opens a new instruction from the sub-bar', async () => {
        mockApi(routes())
        const { user } = renderApp('/instructions')

        await user.click(await screen.findByTestId('instructions-new'))
        await waitFor(() => expect(screen.getByTestId('breadcrumbs')).toHaveTextContent('New public instruction'))
    })

    it('shows the list in flight, a failed read with its request id, and an empty list', async () => {
        mockApi(routes({ 'GET /api/v1/instructions': pending }))
        const loading = renderApp('/instructions')
        expect(await screen.findByTestId('state-loading')).toHaveTextContent('Loading instructions…')
        loading.unmount()

        clearEtagCache()
        mockApi(routes({ 'GET /api/v1/instructions': failure('req-ins-500') }))
        const failed = renderApp('/instructions')
        expect(await screen.findByTestId('state-error')).toHaveTextContent('The instructions could not be loadedInternal server error · Request ID req-ins-500')
        failed.unmount()

        clearEtagCache()
        mockApi(routes({ 'GET /api/v1/instructions': { body: { instructions: [] } } }))
        renderApp('/instructions')
        expect(await screen.findByTestId('state-empty')).toHaveTextContent('No public instructions yet')
        expect(screen.getAllByTestId('instructions-new').length).toBeGreaterThan(0)
    })

    it('lists the tiles on a phone, a tap opening the editor', async () => {
        mockApi(routes())
        const { user } = renderApp('/instructions', { phone: true })

        await waitFor(() => expect(screen.getByTestId('mobile-header-subtitle')).toHaveTextContent('2 public'))
        expect(screen.queryByTestId('instructions-sub-bar')).not.toBeInTheDocument()
        expect(screen.queryByTestId('instruction-details')).not.toBeInTheDocument()
        await user.click(await screen.findByTestId('instruction-tile-INS1'))
        expect(await screen.findByTestId('instruction-editor')).toBeInTheDocument()
    })
})
