import { useEffect, useRef, useSyncExternalStore } from 'react'
import { useLocation } from 'react-router'
import { useToast } from '../../../context/ToastContext'
import i18n from '../../../i18n'
import { getHostRefusal, LEFT_CHANGE_NOT_DONE, LEFT_CHANGE_UNKNOWN, saysOutcome, subscribeHostRefusal } from '../../../stores/hostRefusalStore'
import { engineBridge } from '../../../utils/macBridge'
import { serverMessageText } from '../../../utils/serverMessage'

const NOTICE_MS = 6000
/** The refusals that are the app's own to word: the rest are a host's codes. */
const OWN_WORDS: Record<string, string> = { [LEFT_CHANGE_NOT_DONE]: 'toasts.auth.leftChangeNotDone', [LEFT_CHANGE_UNKNOWN]: 'toasts.auth.leftChangeUnknown' }

/**
 * A host's refusal in the app's words, the moment fetchWithRetry classifies it: one toast per
 * refusal (code and feature) on a page, so a page whose calls are all refused says it once; what
 * became of a change is said for each. A starting engine is left to the engine's own toast. Renders nothing.
 */
export function HostRefusalNotice(): null {
    const refusal = useSyncExternalStore(subscribeHostRefusal, getHostRefusal)
    const { showToast } = useToast()
    const { pathname } = useLocation()
    const said = useRef(new Set<string>())

    useEffect(() => {
        said.current.clear()
    }, [pathname])

    useEffect(() => {
        if (!refusal) return
        if (refusal.code === 'ENGINE_STARTING' && engineBridge()) return
        const key = `${refusal.code}\n${refusal.params?.feature ?? ''}`
        if (said.current.has(key) && !saysOutcome(refusal.code)) return
        said.current.add(key)
        const own = OWN_WORDS[refusal.code]
        const words = own ? i18n.t(own) : serverMessageText({ code: refusal.code, params: refusal.params })
        showToast(words, { duration: NOTICE_MS, outcome: saysOutcome(refusal.code) })
    }, [refusal, showToast])

    return null
}
