import { act, fireEvent, renderHook } from '@testing-library/react'
import { REST_MS, useScrollRest } from '../../../../../components/widgets/CenterWidgets/ConversationListWidget/useScrollRest'

const setTouchPoints = (count: number) => Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: count })
const scroller = () => document.querySelector('[data-testid="center-section-scroll"]')!
const setUp = () => {
    document.body.innerHTML = '<div data-testid="center-section-scroll"><div id="row"></div></div>'
    const row = { current: document.getElementById('row') }
    return renderHook(({ enabled }) => useScrollRest(row, enabled), { initialProps: { enabled: true } })
}
/** Asks when the view rests; true once it does. */
const ask = async (whenAtRest: () => Promise<void>) => {
    const answer = { isAtRest: false }
    whenAtRest().then(() => { answer.isAtRest = true })
    await act(async () => undefined)
    return answer
}
const pass = (ms: number) => act(async () => { jest.advanceTimersByTime(ms) })

beforeEach(() => {
    jest.useFakeTimers()
    setTouchPoints(5)
})
afterEach(() => {
    jest.useRealTimers()
    setTouchPoints(0)
    document.body.innerHTML = ''
})

test('a view nothing moves is at rest', async () => {
    const { result } = setUp()
    expect((await ask(result.current)).isAtRest).toBe(true)
})

test('a fling is over when nothing has scrolled for a moment', async () => {
    const { result } = setUp()
    fireEvent.scroll(scroller())
    const answer = await ask(result.current)
    for (let i = 0; i < 5; i++) {
        await pass(REST_MS - 1)
        fireEvent.scroll(scroller())
    }
    expect(answer.isAtRest).toBe(false)
    await pass(REST_MS)
    expect(answer.isAtRest).toBe(true)
    expect((await ask(result.current)).isAtRest).toBe(true)
})

test('a finger that rests on the text may go on scrolling: it has to leave first', async () => {
    const { result } = setUp()
    fireEvent.touchStart(scroller(), { touches: [{ identifier: 1, target: scroller() }] })
    fireEvent.scroll(scroller())
    const answer = await ask(result.current)
    await pass(REST_MS * 20)
    expect(answer.isAtRest).toBe(false)
    fireEvent.touchEnd(scroller(), { touches: [] })
    await pass(REST_MS)
    expect(answer.isAtRest).toBe(true)
})

test('without a touch screen nothing waits', async () => {
    setTouchPoints(0)
    const { result } = setUp()
    fireEvent.scroll(scroller())
    expect((await ask(result.current)).isAtRest).toBe(true)
})

test('nobody waits for a view that is gone', async () => {
    const { result, rerender } = setUp()
    fireEvent.scroll(scroller())
    const answer = await ask(result.current)
    rerender({ enabled: false })
    await act(async () => undefined)
    expect(answer.isAtRest).toBe(true)
})
