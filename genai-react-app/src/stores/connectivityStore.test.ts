import { RECHECK_MS, getConnectivity, noteNetworkFailure, setConnectivity, watchBrowserConnectivity, whenReachable } from './connectivityStore'

function fakeWindow() {
    const handlers: Record<string, () => void> = {}
    return {
        target: {
            addEventListener: (name: string, handler: () => void) => { handlers[name] = handler },
            removeEventListener: (name: string) => { delete handlers[name] },
        } as unknown as Pick<Window, 'addEventListener' | 'removeEventListener'>,
        fire: (name: string) => handlers[name]?.(),
        handlers,
    }
}

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }

describe('watchBrowserConnectivity', () => {
    beforeEach(() => {
        jest.useFakeTimers()
        setConnectivity({ internet: true, cloud: true })
    })
    afterEach(() => jest.useRealTimers())

    test('the offline event is no internet at once; it is asked again every few seconds until an answer comes', async () => {
        const win = fakeWindow()
        let online = true
        const fetch = jest.fn().mockRejectedValue(new TypeError('Failed to fetch'))
        const stop = watchBrowserConnectivity('https://api.example/health', { fetch, online: () => online, target: win.target })

        online = false
        win.fire('offline')
        expect(getConnectivity()).toEqual({ internet: false, cloud: false })

        online = true
        jest.advanceTimersByTime(RECHECK_MS)
        await flush()
        expect(fetch).toHaveBeenCalledWith('https://api.example/health', expect.objectContaining({ mode: 'no-cors', cache: 'no-store' }))
        expect(getConnectivity().internet).toBe(false)

        fetch.mockResolvedValue({ type: 'opaque' })
        jest.advanceTimersByTime(RECHECK_MS)
        await flush()
        expect(getConnectivity()).toEqual({ internet: true, cloud: true })
        expect(RECHECK_MS).toBeLessThan(5000)
        stop()
        expect(win.handlers).toEqual({})
    })

    test('the online event is checked with a probe before colour comes back', async () => {
        const win = fakeWindow()
        const fetch = jest.fn().mockResolvedValue({ type: 'opaque' })
        const stop = watchBrowserConnectivity('https://api.example/health', { fetch, online: () => true, target: win.target })
        setConnectivity({ internet: false, cloud: false })
        win.fire('online')
        await flush()
        expect(getConnectivity().internet).toBe(true)
        stop()
    })

    test('a request that got no answer has the connection checked now', async () => {
        const win = fakeWindow()
        const fetch = jest.fn().mockRejectedValue(new TypeError('Failed to fetch'))
        const stop = watchBrowserConnectivity('https://api.example/health', { fetch, online: () => true, target: win.target })
        noteNetworkFailure()
        await flush()
        expect(fetch).toHaveBeenCalledTimes(1)
        expect(getConnectivity().internet).toBe(false)
        stop()
    })

    test('whenReachable: after the check that is running, or when the cloud is back', async () => {
        const win = fakeWindow()
        const fetch = jest.fn().mockRejectedValue(new TypeError('Failed to fetch'))
        const stop = watchBrowserConnectivity('https://api.example/health', { fetch, online: () => true, target: win.target })
        const back = jest.fn()
        noteNetworkFailure()
        void whenReachable().then(back)
        await flush()
        await flush()
        expect(fetch).toHaveBeenCalledTimes(1)
        expect(back).not.toHaveBeenCalled()

        fetch.mockResolvedValue({ type: 'opaque' })
        jest.advanceTimersByTime(RECHECK_MS)
        await flush()
        await flush()
        expect(back).toHaveBeenCalledTimes(1)
        stop()
    })

    test('a browser that starts offline is offline from the start', () => {
        const win = fakeWindow()
        const stop = watchBrowserConnectivity('https://api.example/health', { fetch: jest.fn(), online: () => false, target: win.target })
        expect(getConnectivity().internet).toBe(false)
        stop()
    })
})

describe('setConnectivity', () => {
    test('our cloud alone out of reach keeps the internet up', () => {
        setConnectivity({ internet: true, cloud: false })
        expect(getConnectivity()).toEqual({ internet: true, cloud: false })
        setConnectivity({ internet: false, cloud: true })
        expect(getConnectivity()).toEqual({ internet: false, cloud: false })
    })
})
