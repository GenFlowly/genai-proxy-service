import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import type { ToastAction } from '@genflowly/component-library'
import { ToastOptions, useToast } from '../context/ToastContext'
import { DownloadProgress, UpdateAction, UpdateState, macUpdates } from '../utils/macBridge'

interface UpdateToast {
    message: string
    options: ToastOptions
}

/** The whole number of percent downloaded, or null while the whole isn't known (or the Mac app reports none). */
export function percentDownloaded(progress: DownloadProgress | undefined): number | null {
    if (!progress) return null
    if (progress.verifying) return 100
    if (progress.total === null) return null
    return Math.min(100, Math.floor((progress.received / progress.total) * 100))
}

/** The download toast: the percentage and a bar at it once the whole is known, Preparing once the bytes are in. */
function downloadingToast(version: string, progress: DownloadProgress | undefined, t: TFunction): UpdateToast {
    if (progress?.verifying) return { message: t('macApp.update.preparing', { version }), options: { sticky: true, progress: 1 } }
    const percent = percentDownloaded(progress)
    if (percent === null) return { message: t('macApp.update.downloading', { version }), options: { sticky: true, progress: progress ? null : undefined } }
    return { message: t('macApp.update.downloadingPercent', { version, percent }), options: { sticky: true, progress: percent / 100 } }
}

/**
 * What makes a state the same toast as the last one: everything but the download's progress, so
 * a download moving on redraws its toast in place (and a toast the person closed stays closed).
 */
function toastKey(state: UpdateState): string {
    const { progress: _progress, ...rest } = state as UpdateState & { progress?: DownloadProgress }
    return JSON.stringify(rest)
}

/** Why this Mac can't take the release: a later macOS it needs (named), else another kind of Mac. */
function unsupportedText(state: { currentVersion: string; minimumMacOS?: string }, t: TFunction): string {
    return state.minimumMacOS
        ? t('macApp.update.unsupportedMacOS', { version: state.currentVersion, minimumMacOS: state.minimumMacOS })
        : t('macApp.update.unsupported', { version: state.currentVersion })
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
            return sticky(unsupportedText(state, t))
        case 'downloading':
            return downloadingToast(state.version, state.progress, t)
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
            if (state.unsupported) return sticky(unsupportedText(state, t))
            const version = state.version ?? state.minimumVersion
            if (state.downloading) return downloadingToast(version, state.progress, t)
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
 * last state's toast, except a download moving on, which redraws its toast in
 * place. The same state sent again leaves things as they are, so a toast the
 * person closed stays closed. Does nothing outside the Mac app or in one too
 * old to update itself.
 */
export function useMacAppUpdates(): void {
    const { t } = useTranslation()
    const { showToast, updateToast: redrawToast, dismissToast } = useToast()

    useEffect(() => {
        const updates = macUpdates()
        if (!updates) return
        let toastId: string | null = null
        let lastKey = ''
        let lastState = ''
        let heard = false
        let unmounted = false

        const send = (action: UpdateAction) => {
            updates.updateAction(action).catch((error) => console.error(error))
        }
        const show = (state: UpdateState) => {
            const exact = JSON.stringify(state)
            if (exact === lastState) return
            lastState = exact
            const key = toastKey(state)
            const toast = updateToast(state, t, send)
            if (key === lastKey) {
                if (toastId && toast) redrawToast(toastId, toast.message, toast.options)
                return
            }
            lastKey = key
            if (toastId) dismissToast(toastId)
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
    }, [t, showToast, redrawToast, dismissToast])
}
