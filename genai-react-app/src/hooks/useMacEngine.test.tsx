import React from 'react'
import { render, screen, act, fireEvent, waitFor, within } from '@testing-library/react'
import { QueryClientProvider, useQuery } from '@tanstack/react-query'
import { ToastProvider } from '../context/ToastContext'
import { installMacBridge, removeMacBridge } from '../pages/SettingsPage/settingsTestUtils'
import type { MacEngineState } from '../utils/macBridge'
import { CONVERSATION_LIST_CHANGED_EVENT } from '../constants/events'
import { queryClient } from '../queryClient'
import { noteLostChange } from '../stores/engineStore'
import { useMacEngine } from './useMacEngine'

function Probe(): null {
    useMacEngine()
    return null
}

function installEngine(initial: MacEngineState) {
    let handler: ((state: MacEngineState) => void) | null = null
    const bridge = installMacBridge({
        engineState: jest.fn().mockResolvedValue(initial),
        onEngine: jest.fn((next: (state: MacEngineState) => void) => {
            handler = next
            return () => {
                handler = null
            }
        }),
        exportDiagnostics: jest.fn().mockResolvedValue(true),
        retryEngine: jest.fn().mockResolvedValue(undefined),
    })
    const send = (state: MacEngineState) => act(() => handler?.(state))
    return { bridge, send }
}

async function renderHook(): Promise<void> {
    render(<ToastProvider><Probe /></ToastProvider>)
    await act(async () => {})
}

describe('useMacEngine', () => {
    afterEach(() => removeMacBridge())

    it('shows nothing outside the Mac app, in a build without an engine, or once it is ready', async () => {
        await renderHook()
        expect(screen.queryAllByRole('status')).toHaveLength(0)
        installEngine({ kind: 'off' })
        await renderHook()
        expect(screen.queryAllByRole('status')).toHaveLength(0)
    })

    it('says it is getting ready with the download, then starting, then nothing once ready', async () => {
        const { send } = installEngine({ kind: 'installing', received: 0, total: null })
        await renderHook()
        expect(screen.getByRole('status')).toHaveTextContent('Getting Unbiase Code ready…')
        send({ kind: 'installing', received: 50, total: 200 })
        expect(screen.getByRole('status')).toHaveTextContent('Getting Unbiase Code ready… 25%')
        send({ kind: 'starting' })
        expect(screen.getByRole('status')).toHaveTextContent('Starting the engine…')
        send({ kind: 'ready', version: '1.0.0' })
        expect(screen.queryAllByRole('status')).toHaveLength(0)
    })

    it('asks again for what the page shows and could not get while it started, and for nothing else (UA-823)', async () => {
        const failing = jest.fn().mockRejectedValueOnce(new Error('ENGINE_STARTING')).mockResolvedValue('the catalog')
        const fine = jest.fn().mockResolvedValue('the list')
        const gone = jest.fn().mockRejectedValue(new Error('ENGINE_STARTING'))
        const Shown = () => {
            const { data } = useQuery({ queryKey: ['shown'], queryFn: failing, staleTime: Infinity })
            useQuery({ queryKey: ['fine'], queryFn: fine })
            return <p>{data ?? 'nothing yet'}</p>
        }
        await queryClient.prefetchQuery({ queryKey: ['gone'], queryFn: gone })
        const { send } = installEngine({ kind: 'starting' })
        render(<QueryClientProvider client={queryClient}><ToastProvider><Probe /><Shown /></ToastProvider></QueryClientProvider>)
        await waitFor(() => expect(queryClient.getQueryState(['shown'])?.status).toBe('error'))
        send({ kind: 'degraded', restarts: 1 })
        expect(failing).toHaveBeenCalledTimes(1)
        send({ kind: 'ready', version: '1.0.0' })
        expect(await screen.findByText('the catalog')).toBeInTheDocument()
        expect([failing, fine, gone].map(asked => asked.mock.calls.length)).toEqual([2, 1, 1])
        queryClient.clear()
    })

    it('after a change it may have done, asks again for everything the page shows, the chat lists too, once (UA-847)', async () => {
        const list = jest.fn().mockResolvedValue('the list')
        const changed = jest.fn()
        window.addEventListener(CONVERSATION_LIST_CHANGED_EVENT, changed)
        const Shown = () => {
            useQuery({ queryKey: ['shown'], queryFn: list, staleTime: Infinity })
            return null
        }
        const { send } = installEngine({ kind: 'ready', version: '1.0.0' })
        render(<QueryClientProvider client={queryClient}><ToastProvider><Probe /><Shown /></ToastProvider></QueryClientProvider>)
        await waitFor(() => expect(list).toHaveBeenCalledTimes(1))

        noteLostChange()
        send({ kind: 'degraded', restarts: 1 })
        expect([list.mock.calls.length, changed.mock.calls.length]).toEqual([1, 0])
        send({ kind: 'ready', version: '1.0.0' })
        await waitFor(() => expect(list).toHaveBeenCalledTimes(2))
        expect(changed).toHaveBeenCalledTimes(1)

        send({ kind: 'degraded', restarts: 2 })
        send({ kind: 'ready', version: '1.0.0' })
        await act(async () => {})
        expect([list.mock.calls.length, changed.mock.calls.length]).toEqual([2, 1])
        window.removeEventListener(CONVERSATION_LIST_CHANGED_EVENT, changed)
        queryClient.clear()
    })

    it('says it is starting again while it restarts', async () => {
        installEngine({ kind: 'degraded', restarts: 1 })
        await renderHook()
        expect(screen.getByRole('status')).toHaveTextContent('Starting the engine…')
    })

    it('offers Try again next to Export diagnostics for a failure a retry can mend, and not for one only an update mends', async () => {
        const { bridge } = installEngine({ kind: 'failed', code: 'ENGINE_DOWNLOAD_FAILED' })
        await renderHook()
        const toast = screen.getByRole('status')
        expect(within(toast).getByRole('button', { name: 'Export diagnostics' })).toBeInTheDocument()
        await act(async () => {
            fireEvent.click(within(toast).getByRole('button', { name: 'Try again' }))
        })
        expect(bridge.retryEngine).toHaveBeenCalled()
    })

    it('offers no Try again when the app must be updated', async () => {
        installEngine({ kind: 'failed', code: 'ENGINE_SCHEMA_TOO_NEW' })
        await renderHook()
        expect(within(screen.getByRole('status')).queryByRole('button', { name: 'Try again' })).toBeNull()
    })

    it('asks for an update when the data on this Mac is from a newer version', async () => {
        installEngine({ kind: 'failed', code: 'ENGINE_SCHEMA_TOO_NEW' })
        await renderHook()
        expect(screen.getByRole('status')).toHaveTextContent("This Mac's data is from a newer Unbiase Code. Update the app to open it.")
    })

    it("says that a removed account's data couldn't be deleted yet, with Try again, and once it runs that it is still here", async () => {
        const { send } = installEngine({ kind: 'failed', code: 'ENGINE_REMOVAL_FAILED' })
        await renderHook()
        expect(screen.getByRole('status')).toHaveTextContent(/data of an account you removed couldn't be deleted yet\. The disk may be full\./)
        expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
        send({ kind: 'ready', version: '1.0.0', removalOpen: true })
        expect(screen.getByRole('status')).toHaveTextContent('The data of an account you removed is still on this Mac.')
        send({ kind: 'starting' })
        send({ kind: 'ready', version: '1.0.0' })
        expect(screen.queryByRole('status')).toBeNull()
    })

    it('offers Export diagnostics once it cannot run, and says the file is saved', async () => {
        const { bridge } = installEngine({ kind: 'failed', code: 'ENGINE_CRASHED' })
        await renderHook()
        const toast = screen.getByRole('status')
        expect(toast).toHaveTextContent("The engine couldn't start.")
        await act(async () => {
            fireEvent.click(within(toast).getByRole('button', { name: 'Export diagnostics' }))
        })
        expect(bridge.exportDiagnostics).toHaveBeenCalled()
        expect(screen.getAllByRole('status').some((node) => node.textContent?.includes('Diagnostics saved.'))).toBe(true)
    })
})
