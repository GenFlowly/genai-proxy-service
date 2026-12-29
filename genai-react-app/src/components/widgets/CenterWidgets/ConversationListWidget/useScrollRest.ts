import { RefObject, useCallback, useEffect, useRef } from 'react'
import { SCROLLER } from './useKeptView'

/** How long nothing may scroll before a fling counts as over; its last steps come some frames apart. */
export const REST_MS = 150
const MOVE_EVENTS = ['scroll', 'touchstart', 'touchmove', 'touchend', 'touchcancel']

/**
 * Tells when the conversation rests, for what must not happen under a finger or during a fling:
 * turns put above the view meanwhile make Safari on an iPhone blank it, jump back and end the
 * fling. On a device without a touch screen it always rests: a wheel's steps bear it.
 * `row` is an element inside the conversation's scroller.
 */
export function useScrollRest(row: RefObject<HTMLElement>, enabled: boolean): () => Promise<void> {
    const isMovingRef = useRef(false)
    const waitingRef = useRef<(() => void)[]>([])

    useEffect(() => {
        const scroller = row.current?.closest(SCROLLER)
        if (!enabled || !scroller || !navigator.maxTouchPoints) return undefined
        let fingers = 0
        let timer: ReturnType<typeof setTimeout>
        const rest = () => {
            isMovingRef.current = false
            waitingRef.current.splice(0).forEach(go => go())
        }
        const handleMove = (event: Event) => {
            if ('touches' in event) fingers = (event as TouchEvent).touches.length
            isMovingRef.current = true
            clearTimeout(timer)
            if (fingers === 0) timer = setTimeout(rest, REST_MS)
        }
        MOVE_EVENTS.forEach(type => scroller.addEventListener(type, handleMove, { passive: true }))
        return () => {
            MOVE_EVENTS.forEach(type => scroller.removeEventListener(type, handleMove))
            clearTimeout(timer)
            rest()
        }
    }, [row, enabled])

    return useCallback(() => (isMovingRef.current
        ? new Promise<void>(resolve => { waitingRef.current.push(resolve) })
        : Promise.resolve()), [])
}
