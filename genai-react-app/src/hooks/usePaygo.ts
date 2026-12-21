import { useEffect, useState, useSyncExternalStore } from 'react'
import { parseServerDate } from '@genflowly/component-library'
import { getPaygo, PaygoState, subscribePaygo } from '../stores/paygoStore'
import type { ServerMessage } from '../utils/serverMessage'

/** The customer's class, plan, FREE usage and last PAYGO refusal; no request of its own. */
export function usePaygo(): PaygoState {
    return useSyncExternalStore(subscribePaygo, getPaygo)
}

/** True for a PAYGO customer: the BYOK pages are not theirs to see. */
export function useIsPaygo(): boolean {
    return usePaygo().accountClass === 'PAYGO'
}

const resetTime = (message: ServerMessage | null | undefined): number | null => {
    const value = message?.params?.resetsAt
    return value ? parseServerDate(value)?.getTime() ?? null : null
}

/**
 * Why work that needs the AI (indexing memories and chats) can't run right
 * now, as a server message: the last LIMIT_REACHED until its reset, the last
 * NO_PLATFORM_KEY, or, from /onboard, a FREE cap reached until its reset.
 * Null when nothing stops it.
 */
export function paygoNotice(state: PaygoState, now: number): ServerMessage | null {
    const { refusal, usage } = state
    if (refusal?.code === 'NO_PLATFORM_KEY') return refusal
    if (refusal?.code === 'LIMIT_REACHED') {
        const reset = resetTime(refusal)
        if (reset === null || reset > now) return refusal
    }
    if (usage?.limitReached) {
        const reset = parseServerDate(usage.resetsAt)?.getTime()
        if (reset !== undefined && reset > now) {
            return { code: 'LIMIT_REACHED', params: { cap: usage.limitReached, resetsAt: usage.resetsAt } }
        }
    }
    return null
}

/** setTimeout's longest delay is about 24.8 days; a month's reset waits in steps. */
const MAX_WAIT_MS = 2 ** 31 - 1

/** [paygoNotice] for now, read again when the limit it reports resets. */
export function usePaygoNotice(): ServerMessage | null {
    const state = usePaygo()
    const [, setTick] = useState(0)
    const notice = paygoNotice(state, Date.now())
    const reset = resetTime(notice)

    useEffect(() => {
        if (reset === null) return
        const wait = Math.min(Math.max(reset - Date.now(), 0) + 1000, MAX_WAIT_MS)
        const timer = setTimeout(() => setTick(tick => tick + 1), wait)
        return () => clearTimeout(timer)
    }, [reset])

    return notice
}
