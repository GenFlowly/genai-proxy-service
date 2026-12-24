import { useEffect, useRef, useSyncExternalStore } from 'react'
import { useTranslation } from 'react-i18next'
import { config } from '../../../config/env'
import { useToast } from '../../../context/ToastContext'
import { getConnectivity, setConnectivity, subscribeConnectivity, watchBrowserConnectivity } from '../../../stores/connectivityStore'
import { connectivityBridge } from '../../../utils/macBridge'
import { serverMessageText } from '../../../utils/serverMessage'

/** What <html> carries while there is no internet; the theme's veil desaturates the app under it. */
export const CONNECTIVITY_ATTRIBUTE = 'connectivity'
export const OFFLINE_VALUE = 'offline'

/**
 * No internet (I-9 rule 38): one toast when the connection goes, and the whole app desaturated
 * until it returns; then colour back, the toast gone and no other said. The Mac app's probe says
 * so over the bridge; elsewhere the browser's own reachability. Our cloud alone out of reach
 * changes nothing here: the Mac's sync pauses on the Account page. Renders nothing.
 */
export function ConnectivityNotice(): null {
    const { t } = useTranslation()
    const { showToast, dismissToast } = useToast()
    const { internet } = useSyncExternalStore(subscribeConnectivity, getConnectivity)
    const shown = useRef<string | null>(null)

    useEffect(() => {
        const bridge = connectivityBridge()
        if (!bridge) return watchBrowserConnectivity(`${config.backend.baseUrl}/health`)
        const stop = bridge.onConnectivity(setConnectivity)
        void bridge.connectivity().then(setConnectivity).catch(() => undefined)
        return () => {
            stop()
            setConnectivity({ internet: true, cloud: true })
        }
    }, [])

    useEffect(() => {
        const root = document.documentElement
        if (internet) {
            delete root.dataset[CONNECTIVITY_ATTRIBUTE]
            if (shown.current) dismissToast(shown.current)
            shown.current = null
            return
        }
        root.dataset[CONNECTIVITY_ATTRIBUTE] = OFFLINE_VALUE
        if (!shown.current) {
            const text = connectivityBridge() ? serverMessageText({ code: 'NO_INTERNET' }) : t('connectivity.noInternet')
            shown.current = showToast(text, { sticky: true })
        }
    }, [internet, t, showToast, dismissToast])

    useEffect(() => () => {
        delete document.documentElement.dataset[CONNECTIVITY_ATTRIBUTE]
    }, [])

    return null
}
