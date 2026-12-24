import { useEffect } from 'react'
import { useToast } from '../context/ToastContext'
import { macNotices } from '../utils/macBridge'
import { serverMessageText } from '../utils/serverMessage'

/**
 * What the Mac app has to tell the person (UA-633), as a toast in the app's wording of the code:
 * this Mac was removed from the account, and the like. Nothing outside the Mac app.
 */
export function useMacNotices(): void {
    const { showToast } = useToast()
    useEffect(() => {
        const subscribe = macNotices()
        if (!subscribe) return
        return subscribe(notice => {
            showToast(serverMessageText({ code: notice.code, params: notice.params }, notice.code), { duration: 10000 })
        })
    }, [showToast])
}
