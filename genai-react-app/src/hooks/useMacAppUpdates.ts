import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type { ToastAction } from '@genflowly/component-library'
import { ToastOptions, useToast } from '../context/ToastContext'
import { UpdateAction, UpdateState, macUpdates } from '../utils/macBridge'

interface UpdateToast {
    message: string
    options: ToastOptions
}

/** The toast for an update state, or null when that state shows none. */
function updateToast(state: UpdateState, t: TFunction, send: (action: UpdateAction) => void): UpdateToast | null {
    const button = (label: string, action: UpdateAction, primary = false): ToastAction => ({
        label,
        onClick: () => send(action),
        primary,
    })
    const sticky = (message: string, actions: ToastAction[] = []): UpdateToast => ({ message, options: { sticky: true, actions } })

    switch (state.kind) {
        case 'available': {
            if (state.dismissed) return null
            const { version, notes } = state
            const message = notes
                ? t('macApp.update.availableWithNotes', { version, notes })
                : t('macApp.update.available', { version })
            return sticky(message, [
                button(t('macApp.update.update'), 'update', true),
                button(t('macApp.update.notNow'), 'later'),
            ])
        }
        case 'unsupported':
            return sticky(t('macApp.update.unsupported', { version: state.currentVersion }))
        case 'downloading':
            return sticky(t('macApp.update.downloading', { version: state.version }))
        case 'ready':
            if (state.afterJob && state.afterImport) return { message: t('macApp.update.afterJobAndImport'), options: {} }
            if (state.afterJob) return { message: t('macApp.update.afterJob'), options: {} }
            if (state.afterImport) return { message: t('macApp.update.afterImport'), options: {} }
            if (state.onQuit) return null
            return sticky(t('macApp.update.ready', { version: state.version }), [
                button(t('macApp.update.restartNow'), 'restart', true),
                button(t('macApp.update.whenIQuit'), 'install-on-quit'),
            ])
        case 'failed':
            if (state.dismissed) return null
            return sticky(t('macApp.update.failed', { version: state.version }), [
                button(t('macApp.update.tryAgain'), 'retry', true),
                button(t('macApp.update.notNow'), 'later'),
            ])
        case 'up-to-date':
            return { message: t('macApp.update.upToDate'), options: {} }
        case 'update-required': {
            if (state.unsupported) return sticky(t('macApp.update.unsupported', { version: state.currentVersion }))
            const version = state.version ?? state.minimumVersion
            if (state.downloading) return sticky(t('macApp.update.downloading', { version }))
            if (state.failed) {
                return sticky(t('macApp.update.failed', { version }), [
                    button(t('macApp.update.tryAgain'), 'update-and-restart', true),
                ])
            }
            return sticky(t('macApp.update.required', { version: state.minimumVersion }), [
                button(t('macApp.update.updateAndRestart'), 'update-and-restart', true),
            ])
        }
        case 'idle':
            return null
    }
}

/**
 * The Mac app's updates as one toast at a time: each new state replaces the
 * last state's toast. The same state sent again leaves things as they are, so
 * a toast the person closed stays closed. Does nothing outside the Mac app or
 * in one too old to update itself.
 */
export function useMacAppUpdates(): void {
    const { t } = useTranslation()
    const { showToast, dismissToast } = useToast()

    useEffect(() => {
        const updates = macUpdates()
        if (!updates) return
        let toastId: string | null = null
        let lastState = ''
        let heard = false
        let unmounted = false

        const send = (action: UpdateAction) => {
            updates.updateAction(action).catch((error) => console.error(error))
        }
        const show = (state: UpdateState) => {
            const key = JSON.stringify(state)
            if (key === lastState) return
            lastState = key
            if (toastId) dismissToast(toastId)
            const toast = updateToast(state, t, send)
            toastId = toast ? showToast(toast.message, toast.options) : null
        }

        const unsubscribe = updates.onUpdate((state) => {
            heard = true
            show(state)
        })
        // A state the Mac app sent while this read was on its way is newer than the read
        updates.updateState()
            .then((state) => {
                if (!heard && !unmounted) show(state)
            })
            .catch((error) => console.error(error))

        return () => {
            unmounted = true
            unsubscribe()
            if (toastId) dismissToast(toastId)
        }
    }, [t, showToast, dismissToast])
}
