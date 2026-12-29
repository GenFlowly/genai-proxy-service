import { useSyncExternalStore } from 'react'

let readyCount = 0
let lostChange = false
const listeners = new Set<() => void>()

/** The Mac app's engine got ready: it can be asked again (useMacEngine). */
export function noteEngineReady(): void {
    readyCount += 1
    listeners.forEach(listener => listener())
}

/**
 * How often the engine got ready while the page is open; 0 outside the Mac app. A load that failed
 * keeps the count it was made at, and is due again once the count is past it, whichever came first:
 * the refusal or the engine.
 */
export function engineReadyCount(): number {
    return readyCount
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener)
    return () => listeners.delete(listener)
}

export function useEngineReadyCount(): number {
    return useSyncExternalStore(subscribe, engineReadyCount)
}

/** A change may have been done without an answer: what the page shows can be out of date. */
export function noteLostChange(): void {
    lostChange = true
}

/** Whether a change was lost since this was last asked. */
export function takeLostChange(): boolean {
    const lost = lostChange
    lostChange = false
    return lost
}
