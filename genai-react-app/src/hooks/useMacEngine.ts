import { useEffect } from 'react'
import { useTranslation } from 'react-i18next'
import type { TFunction } from 'i18next'
import { ToastOptions, useToast } from '../context/ToastContext'
import { CONVERSATION_LIST_CHANGED_EVENT } from '../constants/events'
import { repeatFailedQueries, repeatQueries } from '../queryClient'
import { noteEngineReady, takeLostChange } from '../stores/engineStore'
import { engineBridge, MacEngineBridge, MacEngineState } from '../utils/macBridge'

/** Failures only an update mends: Retry would fail the same way. */
const NEEDS_UPDATE: ReadonlySet<string> = new Set(['ENGINE_VERSION_MISMATCH', 'ENGINE_SCHEMA_TOO_NEW'])

interface EngineToast {
    message: string
    options: ToastOptions
}

/** The toast for the engine's state: getting it ready with the download's progress, starting, or failed with Export diagnostics. */
export function engineToast(state: MacEngineState, t: TFunction, bridge: MacEngineBridge, saved: () => void): EngineToast | null {
    switch (state.kind) {
        case 'installing': {
            const percent = state.total ? Math.min(100, Math.floor((state.received / state.total) * 100)) : null
            return percent === null
                ? { message: t('macApp.engine.installing'), options: { sticky: true, progress: null } }
                : { message: t('macApp.engine.installingPercent', { percent }), options: { sticky: true, progress: percent / 100 } }
        }
        case 'starting':
        case 'degraded':
            return { message: t('macApp.engine.starting'), options: { sticky: true } }
        case 'failed':
            return {
                message: t(state.code === 'ENGINE_SCHEMA_TOO_NEW' ? 'macApp.engine.tooNew' : 'macApp.engine.failed'),
                options: {
                    sticky: true,
                    actions: [...(bridge.retryEngine && !NEEDS_UPDATE.has(state.code) ? [{
                        label: t('macApp.engine.retry'),
                        primary: true,
                        onClick: () => void bridge.retryEngine?.(),
                    }] : []), {
                        label: t('macApp.engine.exportDiagnostics'),
                        primary: !bridge.retryEngine || NEEDS_UPDATE.has(state.code),
                        onClick: () => void bridge.exportDiagnostics().then(written => { if (written) saved() }),
                    }],
                },
            }
        default:
            return null
    }
}

/** The engine can be asked again: what failed while it couldn't be is, and everything after a change it may have done. */
function askAgain(): void {
    if (takeLostChange()) {
        repeatQueries()
        window.dispatchEvent(new CustomEvent(CONVERSATION_LIST_CHANGED_EVENT))
    } else repeatFailedQueries()
    noteEngineReady()
}

/**
 * The engine's page state in the Mac app (I-9 rule 13): while it gets ready or starts, a toast says
 * so (turns and search wait with ENGINE_STARTING meanwhile); once it can't run, one message offers
 * Export diagnostics. Once it is ready, what failed because it wasn't is asked for again. Nothing
 * outside the Mac app.
 */
export function useMacEngine(): void {
    const { t } = useTranslation()
    const { showToast, updateToast, dismissToast } = useToast()

    useEffect(() => {
        const bridge = engineBridge()
        if (!bridge) return
        let shown: string | null = null
        let lastKind: string | null = null
        const saved = () => showToast(t('macApp.engine.diagnosticsSaved'), { duration: 6000 })
        const show = (state: MacEngineState) => {
            const toast = engineToast(state, t, bridge, saved)
            if (state.kind === lastKind && shown && toast) {
                updateToast(shown, toast.message, toast.options)
                return
            }
            if (state.kind === 'ready' && lastKind !== 'ready') askAgain()
            lastKind = state.kind
            if (shown) dismissToast(shown)
            shown = toast ? showToast(toast.message, toast.options) : null
        }
        const unsubscribe = bridge.onEngine(show)
        void bridge.engineState().then(show).catch(() => undefined)
        return () => {
            unsubscribe()
            if (shown) dismissToast(shown)
        }
    }, [t, showToast, updateToast, dismissToast])
}
