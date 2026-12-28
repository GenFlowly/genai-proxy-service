import { RefObject, useCallback, useEffect, useRef, useState } from 'react'

export const SCROLLER = '[data-testid="center-section-scroll"]'
const TURN = '.conversation-block-item'
const TEXT = 'p, li, pre, tr, img, h1, h2, h3, h4, h5, h6'

/** The library holds the view on the reply a chat opens at for 3 seconds, or until the person takes over. */
export const LANDING_MS = 3200
/** What takes the view over from a landing: the person's own scrolling, pressing or typing. */
const TAKEOVER_EVENTS = ['wheel', 'pointerdown', 'keydown']

/** An element, and where its top sits in the conversation, however far that is scrolled. */
interface Mark {
    element: Element
    top: number
}

const markOf = (scroller: Element, element: Element): Mark => ({
    element,
    top: element.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop,
})

/** The text at the view's top edge, else the first text under it. */
function textAtTop(turn: Element, viewTop: number, viewBottom: number): Element | null {
    let across: Element | null = null
    for (const element of Array.from(turn.querySelectorAll(TEXT))) {
        const { top, bottom } = element.getBoundingClientRect()
        if (bottom <= viewTop) continue
        if (top < viewTop) {
            across = element
            continue
        }
        return top < viewBottom && (!across || across.contains(element)) ? element : across
    }
    return across
}

/**
 * What the person reads at the top of the view: its text, and its turn for when that text is
 * drawn anew. A composer that sticks to the view is none: its place says nothing.
 */
function marksAtTop(scroller: Element): Mark[] {
    const { top, bottom } = scroller.getBoundingClientRect()
    const turn = Array.from(scroller.querySelectorAll(TURN)).find(t => t.getBoundingClientRect().bottom > top)
    if (!turn || turn.querySelector('[data-composer-sticky="true"]')) return []
    const text = textAtTop(turn, top, bottom)
    return (text ? [text, turn] : [turn]).map(element => markOf(scroller, element))
}

const isDrawn = ({ element }: Mark): boolean => {
    if (!element.isConnected) return false
    const { width, height } = element.getBoundingClientRect()
    return width > 0 || height > 0
}

/**
 * Keeps what the person reads where it is while the conversation above it changes height: older
 * turns come in, an image loads, a code block is drawn. The browser's own scroll anchoring is off
 * meanwhile: Safari has none, and the others do nothing at the very top.
 *
 * Until a landing is over (`isSettled` is false) the view belongs to the library. `row` is an
 * element inside the conversation's scroller; `landing` changes with each landing.
 */
export function useKeptView(row: RefObject<HTMLElement>, enabled: boolean, landing: string, onTakeover: () => void): {
    isSettled: boolean
    /** Scrolls to a turn and holds it at the top of the view for a moment. */
    showTurn: (blockId: string, behavior: ScrollBehavior) => void
    /** The same for a turn the library is scrolling to: a correction on the way would end that scroll. */
    holdTurn: (blockId: string) => Element | null
} {
    const [isSettled, setSettled] = useState(false)
    // The turn held at the top of the view until the person takes over
    const shownRef = useRef<Element | null>(null)
    const shownTimer = useRef<ReturnType<typeof setTimeout>>()
    const onTakeoverRef = useRef(onTakeover)
    onTakeoverRef.current = onTakeover

    const release = useCallback(() => {
        clearTimeout(shownTimer.current)
        shownRef.current = null
    }, [])

    useEffect(() => {
        if (!enabled) return undefined
        setSettled(false)
        const timer = setTimeout(() => setSettled(true), LANDING_MS)
        return () => {
            clearTimeout(timer)
            release()
        }
    }, [enabled, landing, release])

    useEffect(() => {
        const scroller = row.current?.closest(SCROLLER)
        if (!enabled || !scroller) return undefined
        const takeOver = (event: Event) => {
            if (row.current?.contains(event.target as Node)) return
            release()
            // Not on every key: a render between a key and the editor's reading of it loses the letter
            if (!isSettled) setSettled(true)
            onTakeoverRef.current()
        }
        TAKEOVER_EVENTS.forEach(type => scroller.addEventListener(type, takeOver, { passive: true }))
        return () => TAKEOVER_EVENTS.forEach(type => scroller.removeEventListener(type, takeOver))
    }, [enabled, row, isSettled, release])

    useEffect(() => {
        const scroller = row.current?.closest<HTMLElement>(SCROLLER)
        const content = row.current?.parentElement
        if (!enabled || !isSettled || !scroller || !content) return undefined

        // What the last correction left undone: Safari scrolls by whole pixels, and many corrections would add up
        let owed = 0
        const read = () => (shownRef.current ? [markOf(scroller, shownRef.current)] : marksAtTop(scroller))
            .map(mark => ({ ...mark, top: mark.top - owed }))
        let marks = read()
        /** Undoes a move of the marks; false when there was none to undo. */
        const keep = (): boolean => {
            const mark = marks.find(isDrawn)
            if (!mark) return true
            const moved = markOf(scroller, mark.element).top - mark.top
            if (Math.abs(moved) < 1) return false
            // 'instant': the container scrolls smoothly, and a smooth correction is a visible move
            const behavior = 'instant' as ScrollBehavior
            const before = scroller.scrollTop
            if (shownRef.current) shownRef.current.scrollIntoView({ behavior, block: 'start' })
            // A place, not a step (scrollBy): Safari on an iPhone takes a step twice while a fling is under way
            else scroller.scrollTo({ top: before + moved, behavior })
            const left = moved - (scroller.scrollTop - before)
            owed = Math.abs(left) < 1 ? left : 0
            return true
        }
        // A scroll can arrive with a change of height in the same frame: undo that first, then read
        const handleScroll = () => {
            keep()
            marks = read()
        }
        const keepAndRead = () => {
            if (keep()) marks = read()
        }
        const sizes = new ResizeObserver(keepAndRead)
        sizes.observe(content)
        // Sizes are told with the next frame. What is drawn anew is made up for before that, or a press
        // in between lands on something else than the person aimed at.
        const drawn = new MutationObserver(keepAndRead)
        drawn.observe(content, { childList: true, subtree: true })
        content.addEventListener('load', keepAndRead, true)
        scroller.addEventListener('scroll', handleScroll, { passive: true })
        scroller.style.setProperty('overflow-anchor', 'none')
        return () => {
            sizes.disconnect()
            drawn.disconnect()
            content.removeEventListener('load', keepAndRead, true)
            scroller.removeEventListener('scroll', handleScroll)
            scroller.style.removeProperty('overflow-anchor')
        }
    }, [enabled, isSettled, row])

    const holdTurn = useCallback((blockId: string) => {
        release()
        shownRef.current = document.querySelector(`${TURN}[data-block-id="${blockId}"]`)
        shownTimer.current = setTimeout(release, LANDING_MS)
        return shownRef.current
    }, [release])

    const showTurn = useCallback((blockId: string, behavior: ScrollBehavior) => {
        // The library's landing ends when the view is taken over by a scroll; its next one would undo this jump
        row.current?.dispatchEvent(new WheelEvent('wheel', { bubbles: true }))
        setSettled(true)
        holdTurn(blockId)?.scrollIntoView({ behavior, block: 'start' })
    }, [row, holdTurn])

    return { isSettled, showTurn, holdTurn }
}
