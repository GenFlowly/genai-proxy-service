import React from 'react'
import { render, screen, act, fireEvent, within } from '@testing-library/react'
import { ToastProvider } from '../context/ToastContext'
import { installMacBridge, removeMacBridge } from '../pages/SettingsPage/settingsTestUtils'
import type { UpdateState } from '../utils/macBridge'
import { useMacAppUpdates } from './useMacAppUpdates'

function Probe(): null {
    useMacAppUpdates()
    return null
}

/** A fake Mac app updater: its state on mount, and `send` for each state it reports after. */
function installUpdater(initial: UpdateState) {
    let handler: ((state: UpdateState) => void) | null = null
    const unsubscribe = jest.fn(() => {
        handler = null
    })
    const bridge = installMacBridge({
        updateState: jest.fn().mockResolvedValue(initial),
        onUpdate: jest.fn((next: (state: UpdateState) => void) => {
            handler = next
            return unsubscribe
        }),
        updateAction: jest.fn().mockResolvedValue(undefined),
    })
    const send = (state: UpdateState) => act(() => handler?.(state))
    return { bridge, send, unsubscribe }
}

async function renderHook(): Promise<ReturnType<typeof render>> {
    const view = render(<ToastProvider><Probe /></ToastProvider>)
    await act(async () => {})
    return view
}

const toasts = () => screen.queryAllByRole('status')
const buttonNames = () => within(screen.getByRole('status')).getAllByRole('button').map((button) => button.textContent || button.getAttribute('aria-label'))

const current = { currentVersion: '0.1.0' }
const idle: UpdateState = { kind: 'idle', ...current }
const available: UpdateState = { kind: 'available', ...current, version: '0.2.0', notes: 'Faster start-up.', dismissed: false }
const downloading: UpdateState = { kind: 'downloading', ...current, version: '0.2.0' }
const progress = (received: number, total: number | null, verifying = false) => ({ received, total, verifying })
const bar = () => within(screen.getByRole('status')).queryByRole('progressbar')
const ready: UpdateState = { kind: 'ready', ...current, version: '0.2.0', afterJob: false, onQuit: false }
const failed: UpdateState = { kind: 'failed', ...current, version: '0.2.0', dismissed: false }
const required: UpdateState = { kind: 'update-required', ...current, minimumVersion: '0.3.0', downloading: false, failed: false }
const unsupported: UpdateState = { kind: 'unsupported', ...current, version: '0.2.0', arch: 'arm64' }
const UNSUPPORTED_TEXT = 'This update needs a Mac with Apple silicon. This Mac stays on 0.1.0.'

describe('useMacAppUpdates', () => {
    afterEach(() => {
        removeMacBridge()
        jest.useRealTimers()
    })

    describe('a toast for each state', () => {
        test.each<[string, UpdateState, string, string[]]>([
            ['available', available, 'Unbiase Code 0.2.0 is available. Faster start-up.', ['Close', 'Update', 'Not now']],
            ['available, no notes', { ...available, notes: '' }, 'Unbiase Code 0.2.0 is available.', ['Close', 'Update', 'Not now']],
            ['downloading', downloading, 'Downloading Unbiase Code 0.2.0…', ['Close']],
            ['ready', ready, 'Unbiase Code 0.2.0 is ready.', ['Close', 'Restart now', 'When I quit']],
            ['failed', failed, "Couldn't download Unbiase Code 0.2.0.", ['Close', 'Try again', 'Not now']],
            ['update required', required, 'Unbiase Code 0.3.0 or later is needed to run coding agents.', ['Close', 'Update and Restart']],
            ['update required, downloading', { ...required, downloading: true }, 'Downloading Unbiase Code 0.3.0…', ['Close']],
            ['update required, downloading a newer one', { ...required, version: '0.3.1', downloading: true }, 'Downloading Unbiase Code 0.3.1…', ['Close']],
            ['update required, failed', { ...required, failed: true }, "Couldn't download Unbiase Code 0.3.0.", ['Close', 'Try again']],
            ['update required, a newer one failed', { ...required, version: '0.3.1', failed: true }, "Couldn't download Unbiase Code 0.3.1.", ['Close', 'Try again']],
            ['unsupported: an Apple silicon release on an Intel Mac', unsupported, UNSUPPORTED_TEXT, ['Close']],
            ['update required by an Apple silicon release, on an Intel Mac', { ...required, version: '0.3.1', unsupported: true }, UNSUPPORTED_TEXT, ['Close']],
            ['unsupported: a release for a later macOS', { ...unsupported, minimumMacOS: '14.0' }, 'This update needs macOS 14.0 or later. This Mac stays on 0.1.0.', ['Close']],
            ['update required by a release for a later macOS', { ...required, unsupported: true, minimumMacOS: '14.0' }, 'This update needs macOS 14.0 or later. This Mac stays on 0.1.0.', ['Close']],
        ])('%s', async (_, state, message, buttons) => {
            installUpdater(state)
            await renderHook()

            expect(screen.getByRole('status')).toHaveTextContent(message)
            expect(buttonNames()).toEqual(buttons)
        })

        test.each<[string, UpdateState, string]>([
            ['ready, restarting after the coding job', { ...ready, afterJob: true }, 'Restarting to update after this coding job finishes.'],
            ['ready, restarting after the import', { ...ready, afterImport: true }, 'Restarting to update after this import finishes.'],
            ['ready, restarting after both', { ...ready, afterJob: true, afterImport: true }, 'Restarting to update after this coding job and this import finish.'],
            ['up to date', { kind: 'up-to-date', ...current }, 'Unbiase Code is up to date.'],
        ])('%s goes away on its own, with no buttons', async (_, state, message) => {
            jest.useFakeTimers()
            installUpdater(state)
            await renderHook()

            expect(screen.getByRole('status')).toHaveTextContent(message)
            expect(within(screen.getByRole('status')).queryAllByRole('button')).toEqual([])
            act(() => {
                jest.advanceTimersByTime(3000)
            })
            act(() => {
                jest.advanceTimersByTime(300)
            })
            expect(toasts()).toEqual([])
        })

        test.each<[string, UpdateState]>([
            ['idle', idle],
            ['available, dismissed', { ...available, dismissed: true }],
            ['ready, installing on quit', { ...ready, onQuit: true }],
            ['failed, dismissed', { ...failed, dismissed: true }],
        ])('%s shows none', async (_, state) => {
            installUpdater(state)
            await renderHook()

            expect(toasts()).toEqual([])
        })

        test.each<[string, UpdateState]>([
            ['unsupported', unsupported],
            ['update required by an unsupported release', { ...required, unsupported: true }],
        ])('%s stays, with no Update button, until the person closes it', async (_, state) => {
            jest.useFakeTimers()
            installUpdater(state)
            await renderHook()

            act(() => {
                jest.advanceTimersByTime(60 * 60 * 1000)
            })

            expect(screen.getByRole('status')).toHaveTextContent(UNSUPPORTED_TEXT)
            expect(screen.getByRole('status')).not.toHaveTextContent('Update')
            expect(buttonNames()).toEqual(['Close'])
        })

        test('a toast with buttons stays until the person acts', async () => {
            jest.useFakeTimers()
            installUpdater(available)
            await renderHook()

            act(() => {
                jest.advanceTimersByTime(60 * 60 * 1000)
            })

            expect(screen.getByRole('status')).toHaveTextContent('Unbiase Code 0.2.0 is available.')
        })
    })

    describe('the download', () => {
        test('a Mac app that reports no progress gets the plain toast, with no bar', async () => {
            installUpdater(downloading)
            await renderHook()

            expect(screen.getByRole('status')).toHaveTextContent('Downloading Unbiase Code 0.2.0…')
            expect(bar()).toBeNull()
        })

        test('shows the percentage and a bar at it, redrawn in place as the download moves on, then Preparing', async () => {
            const { send } = installUpdater({ ...downloading, progress: progress(0, null) })
            await renderHook()
            expect(screen.getByRole('status')).toHaveTextContent('Downloading Unbiase Code 0.2.0…')
            expect(bar()).not.toHaveAttribute('aria-valuenow')
            const first = screen.getByRole('status')

            send({ ...downloading, progress: progress(430, 1000) })
            expect(toasts()).toHaveLength(1)
            expect(screen.getByRole('status')).toBe(first)
            expect(screen.getByRole('status')).toHaveTextContent('Downloading Unbiase Code 0.2.0… 43%')
            expect(bar()).toHaveAttribute('aria-valuenow', '43')

            send({ ...downloading, progress: progress(1000, 1000, true) })
            expect(screen.getByRole('status')).toBe(first)
            expect(screen.getByRole('status')).toHaveTextContent('Preparing Unbiase Code 0.2.0…')
            expect(bar()).toHaveAttribute('aria-valuenow', '100')

            send(ready)
            expect(screen.getByRole('status')).not.toBe(first)
            expect(screen.getByRole('status')).toHaveTextContent('Unbiase Code 0.2.0 is ready.')
        })

        test('a required update downloading shows the same', async () => {
            const { send } = installUpdater({ ...required, version: '0.3.1', downloading: true, progress: progress(1, 4) })
            await renderHook()
            expect(screen.getByRole('status')).toHaveTextContent('Downloading Unbiase Code 0.3.1… 25%')
            expect(bar()).toHaveAttribute('aria-valuenow', '25')

            send({ ...required, version: '0.3.1', downloading: true, progress: progress(4, 4, true) })
            expect(screen.getByRole('status')).toHaveTextContent('Preparing Unbiase Code 0.3.1…')
        })

        test('a closed download toast stays closed as the download moves on', async () => {
            const { send } = installUpdater({ ...downloading, progress: progress(0, 1000) })
            await renderHook()

            fireEvent.click(screen.getByRole('button', { name: 'Close' }))
            send({ ...downloading, progress: progress(500, 1000) })
            send({ ...downloading, progress: progress(1000, 1000, true) })
            expect(toasts()).toEqual([])

            send(ready)
            expect(screen.getByRole('status')).toHaveTextContent('Unbiase Code 0.2.0 is ready.')
        })
    })

    describe('one toast at a time', () => {
        test('a new state replaces the toast', async () => {
            const { send } = installUpdater(available)
            await renderHook()

            send(downloading)
            expect(toasts()).toHaveLength(1)
            expect(screen.getByRole('status')).toHaveTextContent('Downloading Unbiase Code 0.2.0…')

            send(ready)
            expect(toasts()).toHaveLength(1)
            expect(screen.getByRole('status')).toHaveTextContent('Unbiase Code 0.2.0 is ready.')
        })

        test.each<[string, UpdateState]>([
            ['idle', idle],
            ['a dismissed update', { ...available, dismissed: true }],
            ['installing on quit', { ...ready, onQuit: true }],
        ])('%s takes the toast away', async (_, state) => {
            const { send } = installUpdater(available)
            await renderHook()

            send(state)

            expect(toasts()).toEqual([])
        })

        test('closing the download toast keeps it closed for that download, and sends nothing', async () => {
            const { bridge, send } = installUpdater(downloading)
            await renderHook()

            fireEvent.click(screen.getByRole('button', { name: 'Close' }))
            send({ ...downloading })

            expect(toasts()).toEqual([])
            expect(bridge.updateAction).not.toHaveBeenCalled()

            send(failed)
            send(downloading)
            expect(screen.getByRole('status')).toHaveTextContent('Downloading Unbiase Code 0.2.0…')
        })

        test('a state reported while the first read is on its way wins over that read', async () => {
            let resolveRead: (state: UpdateState) => void = () => undefined
            const { bridge, send } = installUpdater(idle)
            ;(bridge.updateState as jest.Mock).mockReturnValue(new Promise<UpdateState>((resolve) => {
                resolveRead = resolve
            }))
            render(<ToastProvider><Probe /></ToastProvider>)

            send(downloading)
            await act(async () => resolveRead(available))

            expect(toasts()).toHaveLength(1)
            expect(screen.getByRole('status')).toHaveTextContent('Downloading Unbiase Code 0.2.0…')
        })
    })

    describe('the buttons', () => {
        test.each<[string, UpdateState, string, string]>([
            ['Update', available, 'Update', 'update'],
            ['Not now on an update', available, 'Not now', 'later'],
            ['Restart now', ready, 'Restart now', 'restart'],
            ['When I quit', ready, 'When I quit', 'install-on-quit'],
            ['Try again', failed, 'Try again', 'retry'],
            ['Not now on a failed download', failed, 'Not now', 'later'],
            ['Update and Restart', required, 'Update and Restart', 'update-and-restart'],
            ['Try again when an update is required', { ...required, failed: true }, 'Try again', 'update-and-restart'],
        ])('%s sends its action and closes the toast', async (_, state, button, action) => {
            const { bridge } = installUpdater(state)
            await renderHook()

            fireEvent.click(screen.getByRole('button', { name: button }))

            expect(bridge.updateAction).toHaveBeenCalledTimes(1)
            expect(bridge.updateAction).toHaveBeenCalledWith(action)
            expect(toasts()).toEqual([])
        })
    })

    test('stops listening, and takes its toast away, when it unmounts', async () => {
        const { unsubscribe } = installUpdater(available)
        const view = await renderHook()

        view.rerender(<ToastProvider>{null}</ToastProvider>)

        expect(unsubscribe).toHaveBeenCalledTimes(1)
        expect(toasts()).toEqual([])
    })

    test('does nothing in a browser', async () => {
        await renderHook()

        expect(toasts()).toEqual([])
    })

    test('does nothing in a Mac app too old to update itself', async () => {
        installMacBridge()
        await renderHook()

        expect(toasts()).toEqual([])
    })
})
