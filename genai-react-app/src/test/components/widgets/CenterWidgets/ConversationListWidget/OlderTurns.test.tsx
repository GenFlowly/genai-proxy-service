import React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import OlderTurns from '../../../../../components/widgets/CenterWidgets/ConversationListWidget/OlderTurns'
import { LANDING_MS } from '../../../../../components/widgets/CenterWidgets/ConversationListWidget/useKeptView'
import { REST_MS } from '../../../../../components/widgets/CenterWidgets/ConversationListWidget/useScrollRest'
import { OlderTurnsContext, OlderTurnsContextValue } from '../../../../../context/OlderTurnsContext'
import { ConversationTurn } from '../../../../../models/conversation.models'

let mockBlocks: ConversationTurn[] = []
let mockRenders = 0
jest.mock('../../../../../context/ConversationContext', () => ({
    useConversation: () => {
        mockRenders++
        return { conversationBlockList: mockBlocks }
    },
}))

const VIEW_HEIGHT = 700
const ROW_HEIGHT = 56

/** A page layout jsdom doesn't have: turns under each other, each with a height, in a view that scrolls. */
let heights: Record<string, number> = {}
let scrollTop = 0
let scrolls: { element: string | null; behavior?: string }[] = []
const heightOf = (id: string) => heights[id] ?? 1000
const turnElements = () => Array.from(document.querySelectorAll('.conversation-block-item'))
const blockIdOf = (element: Element) => element.getAttribute('data-block-id') ?? ''
const topOf = (element: Element) => {
    const all = turnElements()
    const row = screen.queryByTestId('older-turns')?.className ? ROW_HEIGHT : 0
    return all.slice(0, all.indexOf(element)).reduce((sum, e) => sum + heightOf(blockIdOf(e)), row)
}
const rect = (top: number, height: number) => ({ top, bottom: top + height, height, width: height && 600, left: 0, right: 600, x: 0, y: top, toJSON: () => null })
const inView = (id: string) => topOf(document.querySelector(`[data-block-id="${id}"]`)!) - scrollTop

let resizeCallbacks: Set<() => void>
let watched: { options: IntersectionObserverInit; fire: (isIntersecting: boolean) => void }[]

const scroller = () => screen.getByTestId('center-section-scroll')
/** The browser after a change of layout: the observers of sizes are told. */
const resized = () => act(() => { Array.from(resizeCallbacks).forEach(callback => callback()) })
const scrollTo = (top: number) => act(() => {
    scrollTop = top
    fireEvent.scroll(scroller())
})
const personScrollsTo = (top: number) => {
    act(() => { fireEvent.wheel(scroller()) })
    scrollTo(top)
}
const landingOver = () => act(() => { jest.advanceTimersByTime(LANDING_MS) })

const turn = (n: number): ConversationTurn => ({
    conversationBlockId: `b${n}`,
    promptMessageId: `p-${n}`,
    prompt: 'Go on',
    responseMessages: [{ messageId: `r-${n}`, text: 'x', aiVendor: 'OPENAI' }],
    isLoading: false,
    status: 'resolved',
})
const turns = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => turn(from + i))
const before = (count: number) => (count > 0 ? { cursor: `before-${count + 1}`, turns: count, usage: [] } : null)

const loadOlderTurns = jest.fn()
const seekTurn = jest.fn()
let context: OlderTurnsContextValue

let areTurnsDrawn = true
/** The composer rests on the bottom of the view; in use, it is at a place of its own in the conversation. */
let isComposerDocked = true

function Page(): React.ReactElement {
    return (
        <OlderTurnsContext.Provider value={context}>
            <div data-testid="center-section-scroll">
                <div data-testid="center-section">
                    <OlderTurns revealMessageId={null} />
                    {areTurnsDrawn && mockBlocks.map(b => (
                        <div key={b.conversationBlockId} className="conversation-block-item" data-block-id={b.conversationBlockId}>
                            {b.status === 'draft' && <div data-composer-sticky={isComposerDocked} />}
                        </div>
                    ))}
                </div>
            </div>
        </OlderTurnsContext.Provider>
    )
}
let rerender: () => void
const show = () => {
    const view = render(<Page />)
    rerender = () => view.rerender(<Page />)
    return view
}
const update = (changes: Partial<OlderTurnsContextValue>, blocks = mockBlocks) => {
    context = { ...context, ...changes }
    mockBlocks = blocks
    rerender()
    resized()
}

beforeEach(() => {
    jest.useFakeTimers()
    areTurnsDrawn = true
    isComposerDocked = true
    heights = {}
    scrollTop = 0
    scrolls = []
    resizeCallbacks = new Set()
    watched = []
    mockBlocks = turns(51, 75)
    context = {
        older: before(50), isPaged: true, opening: 1, isLoading: false, hasFailed: false, refusal: null, needsSignIn: false,
        loadOlderTurns, soughtTurn: null, seekTurn, outline: null, loadOutline: jest.fn(),
    }
    window.ResizeObserver = class {
        constructor(private callback: () => void) {}
        observe() { resizeCallbacks.add(this.callback) }
        unobserve() { resizeCallbacks.delete(this.callback) }
        disconnect() { resizeCallbacks.delete(this.callback) }
    } as unknown as typeof ResizeObserver
    window.IntersectionObserver = class {
        private entry
        constructor(callback: (entries: { isIntersecting: boolean }[]) => void, options: IntersectionObserverInit) {
            this.entry = { options, fire: (isIntersecting: boolean) => act(() => callback([{ isIntersecting }])) }
        }
        observe() { watched.push(this.entry) }
        unobserve() {}
        disconnect() { watched = watched.filter(w => w !== this.entry) }
    } as unknown as typeof IntersectionObserver
    jest.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
        if (this.getAttribute('data-testid') === 'center-section-scroll') return rect(0, VIEW_HEIGHT)
        if (this.classList.contains('conversation-block-item')) return rect(topOf(this) - scrollTop, heightOf(blockIdOf(this)))
        return rect(0, 0)
    })
    Object.defineProperty(Element.prototype, 'scrollTop', { configurable: true, get: () => scrollTop, set: () => undefined })
    Element.prototype.scrollTo = function (options?: ScrollToOptions | number) {
        const { top = 0, behavior } = options as ScrollToOptions
        scrollTop = top
        scrolls.push({ element: null, behavior })
    } as typeof Element.prototype.scrollTo
    window.HTMLElement.prototype.scrollIntoView = function (this: Element, options?: boolean | ScrollIntoViewOptions) {
        scrollTop = topOf(this)
        scrolls.push({ element: blockIdOf(this), behavior: (options as ScrollIntoViewOptions).behavior })
    }
})
const scrollTopOfElements = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')!
afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
    Object.defineProperty(Element.prototype, 'scrollTop', scrollTopOfElements)
})

describe('asking for the page before', () => {
    test('a chat that came whole has no row and nothing watches it', () => {
        context = { ...context, older: null, isPaged: false }
        show()
        landingOver()
        expect(screen.queryByTestId('older-turns')).not.toBeInTheDocument()
        expect(watched).toHaveLength(0)
        expect(resizeCallbacks.size).toBe(0)
    })

    test('the page is asked for before the top is reached, once the opening is over', () => {
        show()
        expect(watched).toHaveLength(0)
        landingOver()
        expect(watched).toHaveLength(1)
        expect(watched[0].options.root).toBe(scroller())
        expect(parseInt(watched[0].options.rootMargin!, 10)).toBeGreaterThan(0)

        watched[0].fire(false)
        expect(loadOlderTurns).not.toHaveBeenCalled()
        watched[0].fire(true)
        expect(loadOlderTurns).toHaveBeenCalledTimes(1)
    })

    test('a page asked for during a fling waits for its end', async () => {
        Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 5 })
        try {
            show()
            landingOver()
            fireEvent.scroll(scroller())
            watched[0].fire(true)
            const [whenAtRest] = loadOlderTurns.mock.calls[0]
            const comesOnScreen = jest.fn()
            whenAtRest().then(comesOnScreen)
            await act(async () => undefined)
            expect(comesOnScreen).not.toHaveBeenCalled()
            await act(async () => { jest.advanceTimersByTime(REST_MS) })
            expect(comesOnScreen).toHaveBeenCalled()
        } finally {
            Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 0 })
        }
    })

    test('a person who scrolls at once does not wait for the opening', () => {
        show()
        act(() => { fireEvent.wheel(scroller()) })
        expect(watched).toHaveLength(1)
    })

    test('the row is watched anew after each page, so a short page asks for the next by itself', () => {
        show()
        landingOver()
        const [first] = watched
        update({ isLoading: true })
        expect(watched).toHaveLength(0)
        expect(screen.getByRole('status', { name: 'Loading earlier messages' })).toBeInTheDocument()

        update({ isLoading: false, older: before(49) }, turns(50, 75))
        expect(watched).toHaveLength(1)
        expect(watched[0]).not.toBe(first)
    })

    test('with the first turn loaded the row is empty', () => {
        show()
        landingOver()
        update({ older: null }, turns(1, 75))
        expect(watched).toHaveLength(0)
        expect(screen.getByTestId('older-turns')).toBeEmptyDOMElement()
    })

    test('a failed page is said, and asked for again only by the button', () => {
        show()
        landingOver()
        update({ hasFailed: true })
        expect(screen.getByText("Couldn't load earlier messages.")).toBeInTheDocument()
        expect(watched).toHaveLength(0)

        fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
        expect(loadOlderTurns).toHaveBeenCalledTimes(1)
    })

    test('after the session has ended the row says so, and its button is the sign-in', () => {
        show()
        landingOver()
        update({ hasFailed: true, needsSignIn: true })
        expect(screen.getByText("You've been signed out. Sign in to see earlier messages.")).toBeInTheDocument()
        expect(watched).toHaveLength(0)
        expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()

        fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
        expect(loadOlderTurns).toHaveBeenCalledTimes(1)
    })

    test('a page the server refuses is said in its words, and not asked for again', () => {
        show()
        landingOver()
        update({ hasFailed: true, refusal: 'This conversation is too long to open.' })
        expect(screen.getByTestId('older-turns')).toHaveTextContent(/^This conversation is too long to open\.$/)
        expect(screen.queryByRole('button')).toBeNull()
        expect(watched).toHaveLength(0)
        expect(loadOlderTurns).not.toHaveBeenCalled()
    })
})

describe('the view stays where it is', () => {
    test('when a page comes in while the person reads further down', () => {
        show()
        personScrollsTo(1300)
        const at = inView('b52')
        update({ older: before(25) }, turns(26, 75))
        expect(inView('b52')).toBe(at)
        expect(scrolls).toEqual([{ element: null, behavior: 'instant' }])
    })

    test('at the very top, where browsers keep nothing', () => {
        show()
        personScrollsTo(0)
        update({ older: before(25) }, turns(26, 75))
        expect(inView('b51')).toBe(ROW_HEIGHT)
        expect(scrollTop).toBe(25000)
    })

    test('when the last page comes in and the row above goes away', () => {
        show()
        personScrollsTo(10)
        const at = inView('b51')
        update({ older: null }, turns(1, 75))
        expect(inView('b51')).toBe(at)
    })

    test('when a turn above gets its height late, and when one shrinks', () => {
        show()
        personScrollsTo(2500)
        const at = inView('b53')
        heights.b51 = 1777
        resized()
        expect(inView('b53')).toBe(at)
        heights.b51 = 400
        resized()
        expect(inView('b53')).toBe(at)
    })

    test('to the pixel after many corrections, where a browser scrolls by whole pixels', () => {
        const toPlace = Element.prototype.scrollTo
        Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
            const { top = 0, behavior } = options as ScrollToOptions
            toPlace.call(this, { top: Math.trunc(top), behavior })
        } as typeof toPlace
        show()
        personScrollsTo(2500)
        const at = inView('b53')
        for (let i = 1; i <= 10; i++) {
            heights.b51 = 1000 + i * 40.9
            resized()
            act(() => { fireEvent.scroll(scroller()) })
        }
        expect(Math.abs(inView('b53') - at)).toBeLessThan(1)
    })

    test('and what could not be made up for, where the chat ends, is no debt of the next scroll', () => {
        const toPlace = Element.prototype.scrollTo
        Element.prototype.scrollTo = function (this: Element, options?: ScrollToOptions | number) {
            const { top = 0, behavior } = options as ScrollToOptions
            toPlace.call(this, { top: Math.min(top, 2520), behavior })
        } as typeof toPlace
        show()
        personScrollsTo(2500)
        heights.b51 = 1300
        resized()
        expect(scrollTop).toBe(2520)
        scrollTo(2400)
        expect(scrollTop).toBe(2400)
    })

    test('when that comes with the scroll of the same moment', () => {
        show()
        personScrollsTo(2500)
        const at = inView('b53')
        heights.b51 = 1300
        scrollTo(2450)
        // 50 further up in the text than before: the person's scroll and nothing else
        expect(inView('b53')).toBe(at + 50)
        resized()
        expect(inView('b53')).toBe(at + 50)
    })

    test('while a reply grows below, which moves nothing', () => {
        show()
        personScrollsTo(300)
        heights.b75 = 5000
        resized()
        expect(scrolls).toEqual([])
        expect(scrollTop).toBe(300)
    })

    test('as a page is drawn, not with the next frame: a press in between would land on something else', async () => {
        show()
        personScrollsTo(1300)
        const at = inView('b52')
        context = { ...context, older: before(25) }
        mockBlocks = turns(26, 75)
        rerender()
        await act(async () => undefined)
        expect(inView('b52')).toBe(at)
        resized()
        expect(inView('b52')).toBe(at)
        expect(scrolls).toHaveLength(1)
    })

    test('as a picture above gets its size, for the same reason', () => {
        show()
        personScrollsTo(1300)
        const at = inView('b52')
        const picture = document.createElement('img')
        document.querySelector('[data-block-id="b51"]')!.append(picture)
        heights.b51 = 1400
        fireEvent.load(picture)
        expect(inView('b52')).toBe(at)
    })

    test('under a composer someone writes in at the top of the view', () => {
        isComposerDocked = false
        const composer: ConversationTurn = { ...turn(76), status: 'draft', responseMessages: [] }
        mockBlocks = [...turns(51, 75), composer]
        show()
        personScrollsTo(topOf(document.querySelector('[data-block-id="b76"]')!))
        update({ older: before(25) }, [...turns(26, 75), composer])
        expect(inView('b76')).toBe(0)
    })

    test('and with only a composer docked at the bottom in it nothing holds it', () => {
        mockBlocks = [...turns(51, 52), { ...turn(53), status: 'draft', responseMessages: [] }]
        show()
        personScrollsTo(2100)
        heights.b51 = 1500
        resized()
        expect(scrolls).toEqual([])
    })

    test('the opening belongs to the library: nothing is kept before it is over', () => {
        show()
        const setProperty = jest.spyOn(scroller().style, 'setProperty')
        scrollTo(2500)
        heights.b51 = 1777
        resized()
        expect(scrolls).toEqual([])
        expect(setProperty).not.toHaveBeenCalled()
        landingOver()
        expect(setProperty).toHaveBeenCalledWith('overflow-anchor', 'none')
    })

    test('a chat opened again has an opening of its own', () => {
        show()
        landingOver()
        const removeProperty = jest.spyOn(scroller().style, 'removeProperty')
        update({ opening: 2 })
        expect(removeProperty).toHaveBeenCalledWith('overflow-anchor')
        expect(watched).toHaveLength(0)
        landingOver()
        expect(watched).toHaveLength(1)
    })
})

test('a key pressed in a settled view renders nothing: the editor would lose the letter', () => {
    show()
    act(() => { fireEvent.pointerDown(scroller()) })
    const renders = mockRenders
    act(() => { fireEvent.keyDown(scroller()) })
    act(() => { fireEvent.keyDown(scroller()) })
    expect(mockRenders).toBe(renders)
    expect(seekTurn).not.toHaveBeenCalled()
})

describe('a turn just sent', () => {
    const sent = (): ConversationTurn => ({ ...turn(76), promptMessageId: undefined, isLoading: true, status: 'draft', responseMessages: [] })

    test('is held: a page that comes in while the library scrolls to it does not leave the view on the way', () => {
        show()
        personScrollsTo(300)
        update({}, [...turns(51, 75), sent()])
        scrollTo(15000)
        update({ older: before(25) }, [...turns(26, 75), sent()])
        expect(inView('b76')).toBe(0)
        expect(scrolls[scrolls.length - 1]).toEqual({ element: 'b76', behavior: 'instant' })
    })

    test('but not once the person scrolls away, and nothing scrolls by itself', () => {
        show()
        update({}, [...turns(51, 75), sent()])
        expect(scrolls).toEqual([])
        personScrollsTo(300)
        const at = inView('b51')
        update({ older: before(25) }, [...turns(26, 75), sent()])
        expect(inView('b51')).toBe(at)
    })

    test('a reply the chat was opened with is none: the view is not taken to it later', () => {
        show()
        personScrollsTo(300)
        const at = inView('b51')
        update({ older: before(25) }, [...turns(26, 74), { ...turn(75), isLoading: true }])
        expect(inView('b51')).toBe(at)
    })
})

describe('a turn someone asked for', () => {
    test('one that is loaded is scrolled to and held while things above get their height', () => {
        const wheel = jest.fn()
        context = { ...context, soughtTurn: { messageId: 'r-60' } }
        const { container } = show()
        container.addEventListener('wheel', wheel)
        expect(scrolls).toEqual([{ element: 'b60', behavior: 'smooth' }])
        expect(seekTurn).toHaveBeenCalledWith(null)
        expect(loadOlderTurns).not.toHaveBeenCalled()

        update({ soughtTurn: null })
        heights.b51 = 3000
        resized()
        expect(inView('b60')).toBe(0)
        expect(scrolls[1]).toEqual({ element: 'b60', behavior: 'instant' })
    })

    test("the library's hold on the latest reply is ended first, as a person's scroll would", () => {
        const { container } = show()
        const scrollsBefore: number[] = []
        container.addEventListener('wheel', () => scrollsBefore.push(scrolls.length))
        update({ soughtTurn: { number: 60 } })
        expect(scrollsBefore).toEqual([0])
    })

    test('one that is not loaded: page after page until it is there, then shown at once', () => {
        show()
        landingOver()
        update({ soughtTurn: { messageId: 'p-3' } })
        expect(loadOlderTurns).toHaveBeenCalledTimes(1)
        update({ isLoading: true })
        expect(loadOlderTurns).toHaveBeenCalledTimes(1)
        update({ isLoading: false, older: before(25) }, turns(26, 75))
        expect(loadOlderTurns).toHaveBeenCalledTimes(2)
        expect(scrolls.filter(s => s.element)).toEqual([])

        update({ isLoading: false, older: null }, turns(1, 75))
        expect(scrolls.filter(s => s.element)[0]).toEqual({ element: 'b3', behavior: 'instant' })
        expect(seekTurn).toHaveBeenLastCalledWith(null)
    })

    test('by its number, counted over the turns that are not loaded', () => {
        show()
        update({ soughtTurn: { number: 51 } })
        expect(scrolls[0].element).toBe('b51')
        update({ soughtTurn: { number: 50 } })
        expect(loadOlderTurns).toHaveBeenCalledTimes(1)
    })

    test('one the chat does not have is given up when everything is loaded', () => {
        show()
        update({ soughtTurn: { messageId: 'gone' }, older: null }, turns(1, 75))
        expect(seekTurn).toHaveBeenCalledWith(null)
        expect(scrolls.filter(s => s.element)).toEqual([])
        expect(loadOlderTurns).not.toHaveBeenCalled()
    })

    test('one that is not on the page is not kept for later', () => {
        areTurnsDrawn = false
        show()
        update({ soughtTurn: { messageId: 'r-60' } })
        expect(scrolls).toEqual([])
        expect(seekTurn).toHaveBeenCalledWith(null)
    })

    test('a page that fails on the way stops there; Try again goes on', () => {
        show()
        update({ soughtTurn: { messageId: 'p-3' } })
        update({ hasFailed: true })
        expect(loadOlderTurns).toHaveBeenCalledTimes(1)
        fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
        expect(loadOlderTurns).toHaveBeenCalledTimes(2)
        expect(seekTurn).not.toHaveBeenCalled()
    })

    test('a person who scrolls, presses a key or touches the chat gives it up; pressing Try again does not', () => {
        show()
        update({ soughtTurn: { messageId: 'p-3' }, hasFailed: true })
        fireEvent.pointerDown(screen.getByRole('button', { name: 'Try again' }))
        expect(seekTurn).not.toHaveBeenCalled()
        fireEvent.wheel(scroller())
        fireEvent.keyDown(scroller())
        fireEvent.pointerDown(scroller())
        expect(seekTurn.mock.calls).toEqual([[null], [null], [null]])
    })

    test('the next one is held for its own moment', () => {
        show()
        update({ soughtTurn: { messageId: 'r-60' } })
        act(() => { jest.advanceTimersByTime(LANDING_MS - 500) })
        update({ soughtTurn: { messageId: 'r-70' } })
        update({ soughtTurn: null })
        act(() => { jest.advanceTimersByTime(1000) })
        // On the way there, with another turn at the top of the view
        scrollTo(5000)
        heights.b51 = 2000
        resized()
        expect(inView('b70')).toBe(0)
    })

    test('it is held only for a moment, or until the person scrolls', () => {
        show()
        update({ soughtTurn: { messageId: 'r-60' } })
        update({ soughtTurn: null })
        personScrollsTo(5000)
        const at = inView('b55')
        heights.b51 = 2000
        resized()
        expect(inView('b55')).toBe(at)

        update({ soughtTurn: { messageId: 'r-70' } })
        update({ soughtTurn: null })
        landingOver()
        scrollTo(5000)
        const later = inView('b54')
        heights.b51 = 1000
        resized()
        expect(inView('b54')).toBe(later)
    })
})
