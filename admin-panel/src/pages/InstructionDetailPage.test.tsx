import { beforeEach, describe, expect, it } from 'vitest'
import { screen, waitFor } from '@testing-library/react'
import { clearEtagCache } from '../api/client'
import { adminRoutes } from '../test/fixtures'
import { callsTo, failure, mockApi, MockRoute, pending } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'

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

        await user.click(screen.getByTestId('instruction-editor-version-1'))
        expect(screen.getByTestId('instruction-version-badge')).toHaveTextContent('v1 of 2')
        expect(screen.queryByTestId('instruction-discard')).not.toBeInTheDocument()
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
