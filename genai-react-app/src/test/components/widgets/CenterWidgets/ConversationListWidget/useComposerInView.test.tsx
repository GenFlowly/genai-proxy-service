import { act, renderHook } from '@testing-library/react'
import { useComposerInView } from '../../../../../components/widgets/CenterWidgets/ConversationListWidget/useComposerInView'

const VIEW = { top: 0, bottom: 700 }
let composerTop: number
const scrolls: unknown[] = []

const page = (sticky: string) => {
    document.body.innerHTML = `
        <input id="elsewhere">
        <div data-testid="center-section-scroll">
            <div id="composer" data-composer-sticky="${sticky}"><textarea></textarea><button></button></div>
            <input id="in-a-reply">
        </div>`
    document.querySelector('[data-testid="center-section-scroll"]')!.getBoundingClientRect = () => VIEW as DOMRect
    const composer = document.getElementById('composer')!
    composer.getBoundingClientRect = () => ({ top: composerTop }) as DOMRect
    composer.scrollIntoView = options => { scrolls.push(options) }
    return composer
}
const focus = (selector: string) => act(() => { document.querySelector<HTMLElement>(selector)!.focus() })
const nextFrame = () => act(() => { jest.advanceTimersByTime(20) })

beforeEach(() => {
    jest.useFakeTimers()
    scrolls.length = 0
    composerTop = 32000
})
afterEach(() => {
    jest.useRealTimers()
    document.body.innerHTML = ''
})

test('a composer far below the view is put at its top at once when it gets the caret', () => {
    const composer = page('true')
    renderHook(() => useComposerInView())
    focus('textarea')
    // The library takes it off the bottom of the view as an answer to the same event
    composer.setAttribute('data-composer-sticky', 'false')
    expect(scrolls).toEqual([])
    nextFrame()
    expect(scrolls).toEqual([{ behavior: 'instant', block: 'start' }])
})

test('one in view is left to the library, which scrolls there smoothly', () => {
    composerTop = 699
    page('false')
    renderHook(() => useComposerInView())
    focus('textarea')
    nextFrame()
    expect(scrolls).toEqual([])
})

test("a phone's composer stays docked, and nothing scrolls", () => {
    page('true')
    renderHook(() => useComposerInView())
    focus('textarea')
    nextFrame()
    expect(scrolls).toEqual([])
})

test('the caret anywhere else moves nothing', () => {
    page('false')
    renderHook(() => useComposerInView())
    focus('#elsewhere')
    focus('#in-a-reply')
    nextFrame()
    expect(scrolls).toEqual([])
})

test('nothing scrolls once the page is left', () => {
    page('false')
    const { unmount } = renderHook(() => useComposerInView())
    focus('textarea')
    unmount()
    nextFrame()
    focus('#elsewhere')
    focus('textarea')
    nextFrame()
    expect(scrolls).toEqual([])
})
