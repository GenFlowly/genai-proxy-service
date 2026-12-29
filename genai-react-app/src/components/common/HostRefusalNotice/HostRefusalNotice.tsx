import { useEffect, useRef } from 'react'
import { useLocation } from 'react-router'
import { useToast } from '../../../context/ToastContext'
import i18n from '../../../i18n'
import { LEFT_CHANGE_NOT_DONE, LEFT_CHANGE_UNKNOWN, saysOutcome, subscribeHostRefusal, takeHostRefusals } from '../../../stores/hostRefusalStore'
import { hasHostAccount } from '../../../utils/accountFetch'
import { engineBridge } from '../../../utils/macBridge'
import { serverMessageText } from '../../../utils/serverMessage'

const NOTICE_MS = 6000
/** The refusals that are the app's own to word: the rest are a host's codes. An account leaves the page by a switch in the Mac app, and by a sign-out in a browser. */
const OWN_WORDS: Record<string, { switched: string; signedOut: string }> = {
    [LEFT_CHANGE_NOT_DONE]: { switched: 'toasts.auth.leftChangeNotDone', signedOut: 'toasts.auth.signedOutChangeNotDone' },
    [LEFT_CHANGE_UNKNOWN]: { switched: 'toasts.auth.leftChangeUnknown', signedOut: 'toasts.auth.signedOutChangeUnknown' },
}
/** What the switch or the sign-out itself did: it is for whoever is on the page by then. */
const ABOUT_THE_SWITCH: readonly string[] = [LEFT_CHANGE_NOT_DONE, LEFT_CHANGE_UNKNOWN, 'ACCOUNT_CHANGED']

/**
 * A host's refusal in the app's words, the moment fetchWithRetry classifies it: one toast per
 * refusal (code and feature) on a page, so a page whose calls are all refused says it once; what
 * became of a change is said for each. A starting engine is left to the engine's own toast. Stands beside the screens,
 * so that it speaks over the consent screen and the wizard too, and hears each refusal once. Renders nothing.
 */
export function HostRefusalNotice(): null {
    const { showToast } = useToast()
    const { pathname } = useLocation()
    const said = useRef(new Set<string>())

    useEffect(() => {
        said.current.clear()
    }, [pathname])

    useEffect(() => {
        const tell = () => takeHostRefusals().forEach(({ code, params }) => {
            if (code === 'ENGINE_STARTING' && engineBridge()) return
            const key = `${code}\n${params?.feature ?? ''}`
            if (said.current.has(key) && !saysOutcome(code)) return
            said.current.add(key)
            const own = OWN_WORDS[code]
            const words = own ? i18n.t(hasHostAccount() ? own.switched : own.signedOut) : serverMessageText({ code, params })
            showToast(words, { duration: NOTICE_MS, outcome: saysOutcome(code), acrossAccounts: ABOUT_THE_SWITCH.includes(code) })
        })
        tell()
        return subscribeHostRefusal(tell)
    }, [showToast])

    return null
}
