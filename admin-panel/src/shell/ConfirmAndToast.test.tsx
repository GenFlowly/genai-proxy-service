import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { ApiError, clearEtagCache } from '../api/client'
import { adminRoutes, openaiFreeKey } from '../test/fixtures'
import { callsTo, mockApi } from '../test/fetchMock'
import { renderApp } from '../test/renderApp'
import { ConfirmOptions, ConfirmProvider, useConfirm } from './ConfirmContext'
import { ToastProvider, errorToastText, useToast } from './ToastContext'

const sources = import.meta.glob(['../**/*.{ts,tsx}', '!../**/*.test.{ts,tsx}', '!../test/**'], {
    query: '?raw',
    import: 'default',
    eager: true,
}) as Record<string, string>

function ConfirmProbe({ options, onResult }: { options: ConfirmOptions; onResult: (confirmed: boolean) => void }) {
    const confirm = useConfirm()
    return <button onClick={() => void confirm(options).then(onResult)}>Ask</button>
}

const REMOVE: ConfirmOptions = {
    title: 'Remove the key?',
    message: 'It stops working at once.',
    confirmWord: 'REMOVE',
    confirmLabel: 'Remove key',
}

describe('confirm', () => {
    it('stays disabled until the word is typed, then resolves true', async () => {
        const user = userEvent.setup()
        const onResult = vi.fn()
        render(<ConfirmProvider><ConfirmProbe options={REMOVE} onResult={onResult} /></ConfirmProvider>)

        await user.click(screen.getByText('Ask'))
        const dialog = screen.getByTestId('confirm-dialog')
        expect(dialog).toHaveTextContent('It stops working at once.')
        expect(screen.getByText('Type REMOVE to confirm')).toBeInTheDocument()
        const confirmButton = screen.getByTestId('confirm-dialog-confirm')
        expect(confirmButton).toBeDisabled()

        await user.type(screen.getByTestId('confirm-dialog-input'), 'REMOVE')
        expect(confirmButton).toBeEnabled()
        await user.click(confirmButton)
        await waitFor(() => expect(onResult).toHaveBeenCalledWith(true))
        expect(screen.queryByTestId('confirm-dialog')).not.toBeInTheDocument()
    })

    it('resolves false when cancelled', async () => {
        const user = userEvent.setup()
        const onResult = vi.fn()
        render(<ConfirmProvider><ConfirmProbe options={REMOVE} onResult={onResult} /></ConfirmProvider>)

        await user.click(screen.getByText('Ask'))
        await user.click(screen.getByTestId('confirm-dialog-cancel'))
        await waitFor(() => expect(onResult).toHaveBeenCalledWith(false))
    })
})

function ToastProbe({ error }: { error: unknown }) {
    const { showError, showToast } = useToast()
    return (
        <>
            <button onClick={() => showError(error)}>Fail</button>
            <button onClick={() => showToast('Saved')}>Save</button>
        </>
    )
}

describe('toasts', () => {
    it('show an API failure with its request id, once while it is on screen', async () => {
        const user = userEvent.setup()
        const error = new ApiError({ message: 'Admin access required', status: 403, requestId: 'req-42' })
        render(<ToastProvider><ToastProbe error={error} /></ToastProvider>)

        await user.click(screen.getByText('Fail'))
        await user.click(screen.getByText('Fail'))
        const toasts = screen.getAllByTestId('toast')
        expect(toasts).toHaveLength(1)
        expect(toasts[0]).toHaveTextContent('Admin access required · Request ID req-42')

        await user.click(screen.getByText('Save'))
        expect(screen.getAllByTestId('toast').map((toast) => toast.textContent)).toContain('Saved')
    })

    it('word an error without a request id by its message, and anything else by the fallback', () => {
        expect(errorToastText(new Error('Boom'))).toBe('Boom')
        expect(errorToastText('?', 'Could not copy the link.')).toBe('Could not copy the link.')
    })
})

describe('pages use the typed confirm and toasts', () => {
    beforeEach(() => {
        clearEtagCache()
    })

    it('no page calls the browser confirm or alert', () => {
        const offenders = Object.entries(sources)
            .filter(([, text]) => /window\.(confirm|alert)\s*\(|\b(?<!\.)(confirm|alert)\s*\(\s*['"`]/.test(text))
            .map(([file]) => file)
        expect(offenders).toEqual([])
        expect(Object.keys(sources).length).toBeGreaterThan(20)
    })

    it('retires a system key only after RETIRE is typed', async () => {
        const fetchMock = mockApi({
            ...adminRoutes(),
            'POST /api/v1/admin/system-api-keys/SAK0a1b2c3d4e5f/retire': {
                body: { ...openaiFreeKey, status: 'RETIRING', retireAt: '2026-12-23T10:00:00Z' },
            },
        })
        const browserConfirm = vi.spyOn(window, 'confirm')
        const { user } = renderApp('/system-api-keys')

        const retire = await screen.findByTestId('key-dock-retire')
        await user.click(retire)
        expect(await screen.findByRole('heading', { name: 'Retire openai-free-01?' })).toBeInTheDocument()
        await user.click(screen.getByTestId('confirm-dialog-cancel'))
        expect(callsTo(fetchMock, 'POST', '/api/v1/admin/system-api-keys/SAK0a1b2c3d4e5f/retire')).toHaveLength(0)

        await user.click(retire)
        await user.type(await screen.findByTestId('confirm-dialog-input'), 'RETIRE')
        await user.click(screen.getByTestId('confirm-dialog-confirm'))
        await waitFor(() => expect(callsTo(fetchMock, 'POST', '/api/v1/admin/system-api-keys/SAK0a1b2c3d4e5f/retire')).toHaveLength(1))
        expect(browserConfirm).not.toHaveBeenCalled()
    })

    it('disables a default action after DISABLE is typed, then says so in a toast', async () => {
        const fetchMock = mockApi({
            ...adminRoutes(),
            'DELETE /api/v1/admin/request-agent-map/CONVERSATION_TITLE': { body: { status: 'success' } },
        })
        const { user } = renderApp('/mappings')

        await user.click(await screen.findByTestId('action-disable-CONVERSATION_TITLE'))
        expect(await screen.findByRole('heading', { name: 'Disable Conversation Title Generation?' })).toBeInTheDocument()
        await user.type(screen.getByTestId('confirm-dialog-input'), 'DISABLE')
        await user.click(screen.getByTestId('confirm-dialog-confirm'))

        await waitFor(() => expect(callsTo(fetchMock, 'DELETE', '/api/v1/admin/request-agent-map/CONVERSATION_TITLE')).toHaveLength(1))
        expect(await screen.findByText('Conversation Title Generation is off until it is mapped again')).toBeInTheDocument()
    })

    it('deletes an agent after DELETE is typed, warning about the actions it serves', async () => {
        const fetchMock = mockApi({ ...adminRoutes(), 'DELETE /api/v1/agents/GRPTITLE': { body: { status: 'success' } } })
        const { user } = renderApp('/default-agents')

        await user.click(await screen.findByTestId('agent-tile-GRPTITLE'))
        await user.click(await screen.findByTestId('agent-delete'))
        expect(await screen.findByRole('heading', { name: 'Delete agent “Title maker”?' })).toBeInTheDocument()
        expect(screen.getByTestId('confirm-dialog')).toHaveTextContent('It serves Conversation Title Generation')
        await user.type(screen.getByTestId('confirm-dialog-input'), 'DELETE')
        await user.click(screen.getByTestId('confirm-dialog-confirm'))
        await waitFor(() => expect(callsTo(fetchMock, 'DELETE', '/api/v1/agents/GRPTITLE')).toHaveLength(1))
        expect(await screen.findByText('Title maker deleted')).toBeInTheDocument()
    })

    it('reports a failed read as an error toast with the request id', async () => {
        mockApi({
            ...adminRoutes(),
            'GET /api/v1/admin/usage-rate-card': {
                status: 403,
                body: { error: 'Admin access required', code: 'ADMIN_ACCESS_REQUIRED' },
                headers: { 'X-Request-Id': 'req-rate-403' },
            },
        })
        renderApp('/usage-rate-card')

        const text = 'Admin access required: your account is not on the admin allowlist. · Request ID req-rate-403'
        expect((await screen.findAllByTestId('toast')).map((toast) => toast.textContent)).toContain(text)
        expect(screen.getByTestId('state-error')).toHaveTextContent('The rate card could not be loaded')
    })

    it('reports a save as a toast instead of an inline message, and a failed one with its request id', async () => {
        let fail = false
        mockApi({
            ...adminRoutes(),
            'PUT /api/v1/admin/usage-rate-card': () => (fail
                ? { status: 400, body: { error: 'rateKey must not be blank', code: 'ADMIN_RATE_KEY_BLANK' }, headers: { 'X-Request-Id': 'req-put' } }
                : { body: { status: 'success' } }),
        })
        const { user } = renderApp('/usage-rate-card')

        const field = await screen.findByTestId('usage-rate-web_search#basic')
        await user.clear(field)
        await user.type(field, '0.009')
        const save = screen.getByTestId('usage-rate-save-web_search#basic')
        await user.click(save)
        expect(await screen.findByText('Basic search saved at $0.0090 per credit')).toBeInTheDocument()

        fail = true
        await user.clear(field)
        await user.type(field, '0.01')
        await act(async () => {
            await user.click(save)
        })
        expect(await screen.findByText('The rate key must not be blank · Request ID req-put')).toBeInTheDocument()
        expect(document.querySelector('.banner.error, .row-message')).toBeNull()
    })
})
