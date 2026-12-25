import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor, within } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { adminRoutes } from '../test/fixtures'
import { callsTo, failure, mockApi, MockRoute, pending } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

const partBlocks = [
    { type: 'text', text: 'Be brief.' },
    { type: 'part', partId: 'PRT-1', version: null },
    { type: 'part', partId: 'PRT-2', version: 1 },
]

const withParts: Record<string, MockRoute> = {
    'GET /api/v1/instructions': {
        body: {
            instructions: [{
                id: 'INS9',
                name: 'Analyst',
                version: 4,
                instruction: 'Be brief.\n\nCite every source.\n\nUse bullet points.',
                role: 'OWNER',
                blocks: partBlocks,
                parts: [
                    { partId: 'PRT-1', name: 'Citations', creatorName: 'maria', version: null, renderedVersion: 3, latestVersion: 3, text: 'Cite every source.' },
                    { partId: 'PRT-2', name: 'Output format', creatorName: 'sam', version: 1, renderedVersion: 1, latestVersion: 2, text: 'Use bullet points.' },
                ],
            }],
        },
    },
    'GET /api/v1/versioning/instructions/INS9/versions': {
        body: { publishedVersion: 4, versions: [{ version: 4, createdAt: '2026-12-22T10:00:00Z', authorId: 'CUADMIN', reason: 'PART_UPDATED' }] },
    },
}

function routes(overrides: Record<string, MockRoute> = {}): Record<string, MockRoute> {
    return {
        ...adminRoutes(),
        'POST /api/v1/instruction': { body: { id: 'INS1', name: 'Persona designer', version: 3, instruction: 'You are a persona designer.' } },
        'POST /api/v1/instruction/share': { body: { status: 'success' } },
        ...overrides,
    }
}

describe('the instruction editor', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('opens the latest version, public, with its versions to switch between', async () => {
        mockApi(routes())
        const { user } = renderApp('/instructions/INS1')

        expect(await screen.findByTestId('instruction-editor-name')).toHaveValue('Persona creator')
        expect(screen.getByTestId('instruction-sub-bar')).toHaveTextContent('Public')
        expect(screen.getByTestId('instruction-version-badge')).toHaveTextContent('v2 · latest')

        await user.click(await screen.findByTestId('instruction-editor-version-1'))
        await waitFor(() => expect(screen.getByTestId('instruction-version-badge')).toHaveTextContent('v1 of 2'))
        expect(screen.queryByTestId('instruction-discard')).not.toBeInTheDocument()
    })

    it('opens an instruction with parts in the block editor, each part a box as on the website, and saves its blocks', async () => {
        const fetchMock = mockApi(routes(withParts))
        const { user } = renderApp('/instructions/INS9')

        expect(await screen.findByTestId('instruction-blocks-editor')).toBeInTheDocument()
        expect(screen.getByTestId('instruction-blocks-name')).toHaveValue('Analyst')
        const following = await screen.findByTestId('part-box-1')
        expect(within(following).getByTestId('part-box-1-name')).toHaveTextContent('Citations')
        expect(within(following).getByTestId('part-box-1-owner')).toHaveTextContent('by maria')
        expect(within(following).getByTestId('part-box-1-follow-latest')).toBeChecked()
        expect(within(following).getByTestId('part-box-1-text')).toHaveTextContent('Cite every source.')
        const pinned = screen.getByTestId('part-box-2')
        expect(within(pinned).getByTestId('part-box-2-pin-version')).toBeChecked()
        expect(within(pinned).getByTestId('part-box-2-text')).toHaveTextContent('Use bullet points.')

        await user.click(screen.getByTestId('instruction-blocks-save'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/instruction')).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', '/api/v1/instruction')[0].body).toEqual({
            instructionName: 'Analyst',
            existingInstructionId: 'INS9',
            blocks: partBlocks,
        })
        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/instruction/share')).toHaveLength(1))
    })

    it('says when a part is not shared with this account, naming its owner, and when it no longer exists', async () => {
        mockApi(routes({
            ...withParts,
            'GET /api/v1/instructions': {
                body: {
                    instructions: [{
                        id: 'INS9',
                        name: 'Analyst',
                        version: 4,
                        instruction: 'Be brief.\n\nCite every source.\n\nUse bullet points.',
                        role: 'OWNER',
                        blocks: partBlocks,
                        parts: [
                            { partId: 'PRT-1', name: 'Citations', creatorName: 'sam', version: null, renderedVersion: 3, unavailable: true, text: 'Cite every source.' },
                            { partId: 'PRT-2', name: 'Output format', version: 1, renderedVersion: 1, unavailable: true, deleted: true, text: 'Use bullet points.' },
                        ],
                    }],
                },
            },
        }))
        renderApp('/instructions/INS9')

        expect(await screen.findByTestId('part-box-1-owner')).toHaveTextContent('by sam · not shared with this account')
        expect(screen.getByTestId('part-box-2-owner')).toHaveTextContent(/^no longer available$/)
        expect(screen.getByTestId('part-box-2-name')).toHaveTextContent('Output format')
        expect(screen.getByTestId('part-box-2-text')).toHaveTextContent('Use bullet points.')
    })

    it('turns a removed part into a text block holding the text it had', async () => {
        const fetchMock = mockApi(routes(withParts))
        const { user } = renderApp('/instructions/INS9')

        await user.click(await screen.findByTestId('part-box-2-menu'))
        await user.click(await screen.findByTestId('part-box-2-remove'))
        await waitFor(() => expect(screen.queryByTestId('part-box-2')).not.toBeInTheDocument())
        expect(screen.getByTestId('instruction-discard')).toBeInTheDocument()
        await user.click(screen.getByTestId('instruction-blocks-save'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/instruction')).toHaveLength(1))
        // The box sat on a line of its own; its text keeps that line's breaks, which the renderer trims.
        expect(callsTo(fetchMock, 'POST', '/api/v1/instruction')[0].body).toEqual({
            instructionName: 'Analyst',
            existingInstructionId: 'INS9',
            blocks: [partBlocks[0], partBlocks[1], { type: 'text', text: expect.stringMatching(/^\s*Use bullet points\.\s*$/) }],
        })
    })

    it('saves an edit as a new public version and says which', async () => {
        const fetchMock = mockApi(routes())
        const { user } = renderApp('/instructions/INS1')

        const name = await screen.findByTestId('instruction-editor-name')
        await user.clear(name)
        await user.type(name, 'Persona designer')
        await user.click(screen.getByTestId('instruction-editor-save'))

        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/instruction')).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', '/api/v1/instruction')[0].body).toEqual({
            instruction: 'You are a persona designer.',
            instructionName: 'Persona designer',
            existingInstructionId: 'INS1',
        })
        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/instruction/share')).toHaveLength(1))
        expect(callsTo(fetchMock, 'POST', '/api/v1/instruction/share')[0].body).toEqual({ instructionId: 'INS1', targetCustomerId: 'PUBLIC', role: 'VIEW' })
        expect(await screen.findByText('Saved version 3')).toBeInTheDocument()
    })

    it('discards changes back to the version on screen', async () => {
        mockApi(routes())
        const { user } = renderApp('/instructions/INS1')

        const name = await screen.findByTestId('instruction-editor-name')
        await user.type(name, ' draft')
        await user.click(screen.getByTestId('instruction-discard'))
        expect(name).toHaveValue('Persona creator')
        expect(screen.queryByTestId('instruction-discard')).not.toBeInTheDocument()
    })

    it('shows a refused save with its request id', async () => {
        mockApi(routes({ 'POST /api/v1/instruction': failure('req-ins-save', 400, 'INVALID_REQUEST_BODY', 'Invalid') }))
        const { user } = renderApp('/instructions/INS1')

        await user.type(await screen.findByTestId('instruction-editor-name'), '!')
        await user.click(screen.getByTestId('instruction-editor-save'))
        expect(await screen.findByText('Invalid request body · Request ID req-ins-save')).toBeInTheDocument()
    })

    it('deletes the instruction only after DELETE is typed, then returns to the list', async () => {
        const fetchMock = mockApi(routes({ 'DELETE /api/v1/instruction/INS1': { body: { status: 'success' } } }))
        const { user } = renderApp('/instructions/INS1')

        await user.click(await screen.findByTestId('instruction-editor-delete'))
        await user.type(await screen.findByTestId('confirm-dialog-input'), 'DELETE')
        await user.click(screen.getByTestId('confirm-dialog-confirm'))
        await waitFor(() => expect(callsTo(fetchMock, 'DELETE', '/api/v1/instruction/INS1')).toHaveLength(1))
        expect(await screen.findByText('Instruction deleted')).toBeInTheDocument()
        expect(await screen.findByTestId('instructions-sub-bar')).toBeInTheDocument()
    })

    it('starts a new instruction empty, with no versions or delete', async () => {
        const fetchMock = mockApi(routes())
        renderApp('/instructions/new')

        expect(await screen.findByTestId('instruction-editor-name')).toHaveValue('')
        expect(screen.getByTestId('instruction-editor-save')).toBeDisabled()
        expect(screen.queryByTestId('instruction-editor-delete')).not.toBeInTheDocument()
        expect(screen.queryByTestId('instruction-version-badge')).not.toBeInTheDocument()
        expect(callsTo(fetchMock, 'GET', '/api/v1/instructions')).toHaveLength(0)
    })

    it('shows the instruction in flight and a failed read with its request id', async () => {
        mockApi(routes({ 'GET /api/v1/instructions': pending }))
        const loading = renderApp('/instructions/INS1')
        expect(await screen.findByTestId('state-loading')).toHaveTextContent('Loading the instruction…')
        loading.unmount()

        clearEtagCache()
        mockApi(routes({ 'GET /api/v1/instructions': failure('req-ins-404', 500) }))
        renderApp('/instructions/INS1')
        expect(await screen.findByTestId('state-error')).toHaveTextContent('Request ID req-ins-404')
    })

    it('is editable on a phone, as the board draws it', async () => {
        const fetchMock = mockApi(routes())
        const { user } = renderApp('/instructions/INS1', { phone: true })

        expect(screen.queryByTestId('desktop-only-notice')).not.toBeInTheDocument()
        const name = await screen.findByTestId('instruction-editor-name')
        await waitFor(() => expect(screen.getByTestId('mobile-header-title')).toHaveTextContent('Persona creator'))
        await user.type(name, ' v3')
        await user.click(screen.getByTestId('instruction-editor-save'))
        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/instruction')).toHaveLength(1))
    })
})
