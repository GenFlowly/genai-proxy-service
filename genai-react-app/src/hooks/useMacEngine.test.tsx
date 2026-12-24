import React from 'react'
import { render, screen, act, fireEvent, within } from '@testing-library/react'
import { ToastProvider } from '../context/ToastContext'
import { installMacBridge, removeMacBridge } from '../pages/SettingsPage/settingsTestUtils'
import type { MacEngineState } from '../utils/macBridge'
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
