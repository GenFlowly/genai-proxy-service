import { useSyncExternalStore } from 'react'

/** The web app's phone breakpoint (genai-react-app constants/breakpoints.ts MOBILE_BREAKPOINT). */
export const PHONE_BREAKPOINT = 768

const PHONE_QUERY = `(max-width: ${PHONE_BREAKPOINT}px)`

function phoneQuery(): MediaQueryList | null {
    return typeof window.matchMedia === 'function' ? window.matchMedia(PHONE_QUERY) : null
}

function subscribe(onChange: () => void): () => void {
    const query = phoneQuery()
    query?.addEventListener?.('change', onChange)
    return () => query?.removeEventListener?.('change', onChange)
}

const isPhoneNow = () => phoneQuery()?.matches ?? false

/** Whether the window is phone-sized: the shell then shows the phone header and menu instead of the sidebar. */
export function useIsPhone(): boolean {
    return useSyncExternalStore(subscribe, isPhoneNow)
}
