type Listener = (event: MediaQueryListEvent) => void

let phone = false
const widthListeners = new Set<Listener>()

const isWidthQuery = (query: string) => query.includes('max-width')

/** jsdom has no layout: the shell's phone check reads this flag through matchMedia instead. */
export function setPhoneWidth(isPhone: boolean): void {
    phone = isPhone
    widthListeners.forEach((listener) => listener({ matches: isPhone } as MediaQueryListEvent))
}

window.matchMedia = (query: string): MediaQueryList => ({
    matches: isWidthQuery(query) ? phone : false,
    media: query,
    onchange: null,
    addListener: () => undefined,
    removeListener: () => undefined,
    addEventListener: (_type: string, listener: Listener) => {
        if (isWidthQuery(query)) widthListeners.add(listener)
    },
    removeEventListener: (_type: string, listener: Listener) => {
        widthListeners.delete(listener)
    },
    dispatchEvent: () => true,
}) as unknown as MediaQueryList
