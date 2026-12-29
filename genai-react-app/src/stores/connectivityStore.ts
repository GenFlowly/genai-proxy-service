/**
 * Whether the app reaches the internet and our cloud (I-9 rule 38). `internet` false: nothing
 * outside this device answers. `cloud` false with the internet up: only our cloud is out of reach.
 * Fed by the Mac app's probe over the bridge, or on the website and the phone's browser by
 * [watchBrowserConnectivity].
 */
export interface Connectivity {
    internet: boolean
    cloud: boolean
}

const ONLINE: Connectivity = { internet: true, cloud: true }
const OFFLINE: Connectivity = { internet: false, cloud: false }

let state: Connectivity = ONLINE
const listeners = new Set<() => void>()

export function subscribeConnectivity(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
}

export function getConnectivity(): Connectivity {
    return state
}

export function setConnectivity(next: Connectivity): void {
    if (next.internet === state.internet && next.cloud === state.cloud) return
    state = next.internet && next.cloud ? ONLINE : { internet: next.internet, cloud: next.cloud && next.internet }
    listeners.forEach(listener => listener())
}

/** How often a browser that lost the connection asks again, so its return shows within 5 s. */
export const RECHECK_MS = 3000
/** How long one probe may take before it counts as unanswered. */
export const PROBE_TIMEOUT_MS = 3000

let probeNow: (() => Promise<void>) | null = null

/** A request failed without an answer (fetch threw): the browser watch checks the connection now. */
export function noteNetworkFailure(): void {
    void probeNow?.()
}

/** Resolves once our cloud answers: after a check now, or when it is back. */
export async function whenReachable(): Promise<void> {
    await probeNow?.()
    if (state.cloud) return
    await new Promise<void>(resolve => {
        const stop = subscribeConnectivity(() => {
            if (!state.cloud) return
            stop()
            resolve()
        })
    })
}

interface BrowserDeps {
    fetch: typeof fetch
    online: () => boolean
    target: Pick<Window, 'addEventListener' | 'removeEventListener'>
}

const browserDeps = (): BrowserDeps => ({
    fetch: (...args) => fetch(...args),
    online: () => navigator.onLine !== false,
    target: window,
})

/**
 * The browser's own reachability: its offline and online events, each checked with a probe of our
 * API's health route (no-cors: any answer at all counts). While out of reach it asks again every
 * RECHECK_MS. On the website our cloud is the whole app, so out of reach is no internet. Returns
 * the stop.
 */
export function watchBrowserConnectivity(probeUrl: string, deps: BrowserDeps = browserDeps()): () => void {
    let timer: ReturnType<typeof setTimeout> | null = null
    let stopped = false
    let probing: Promise<void> | null = null

    const schedule = () => {
        if (timer) clearTimeout(timer)
        timer = stopped ? null : setTimeout(() => void probe(), RECHECK_MS)
    }

    const probe = (): Promise<void> => {
        if (stopped) return Promise.resolve()
        probing ??= check().finally(() => { probing = null })
        return probing
    }

    const check = async () => {
        const controller = new AbortController()
        const abort = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS)
        let reached = false
        try {
            if (deps.online()) {
                await deps.fetch(probeUrl, { mode: 'no-cors', cache: 'no-store', signal: controller.signal })
                reached = true
            }
        } catch {
            reached = false
        } finally {
            clearTimeout(abort)
        }
        if (stopped) return
        setConnectivity(reached ? ONLINE : OFFLINE)
        if (!reached) schedule()
    }

    const offline = () => {
        setConnectivity(OFFLINE)
        schedule()
    }
    const online = () => void probe()

    deps.target.addEventListener('offline', offline)
    deps.target.addEventListener('online', online)
    probeNow = probe
    if (!deps.online()) offline()

    return () => {
        stopped = true
        if (timer) clearTimeout(timer)
        deps.target.removeEventListener('offline', offline)
        deps.target.removeEventListener('online', online)
        probeNow = null
    }
}
