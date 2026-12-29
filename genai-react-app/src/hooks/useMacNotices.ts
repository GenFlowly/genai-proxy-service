import { useEffect } from 'react'
import { useToast } from '../context/ToastContext'
import { macNotices } from '../utils/macBridge'
import { serverMessageText } from '../utils/serverMessage'

/** What ended an account on this Mac: another one, or none, is on the page as it is said. */
const ABOUT_AN_ACCOUNT_THAT_WENT: readonly string[] = ['DEVICE_REVOKED', 'ACCOUNT_DELETED']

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
            showToast(serverMessageText({ code: notice.code, params: notice.params }, notice.code), {
                duration: 10000, acrossAccounts: ABOUT_AN_ACCOUNT_THAT_WENT.includes(notice.code),
            })
        })
    }, [showToast])
}
