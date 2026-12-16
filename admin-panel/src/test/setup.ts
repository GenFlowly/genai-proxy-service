import '@testing-library/jest-dom/vitest'
import { afterEach, beforeEach, vi } from 'vitest'
import { cleanup } from '@testing-library/react'
import '../i18n'
import { auth0State, resetAuth0State } from './auth0Mock'
import { setPhoneWidth } from './viewport'

vi.mock('@auth0/auth0-react', () => ({
    useAuth0: () => auth0State,
    Auth0Provider: ({ children }: { children: unknown }) => children,
}))

class NoopObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
        return []
    }
}

Object.defineProperty(window, 'ResizeObserver', { writable: true, configurable: true, value: NoopObserver })
Object.defineProperty(window, 'IntersectionObserver', { writable: true, configurable: true, value: NoopObserver })
window.HTMLElement.prototype.scrollIntoView = function scrollIntoView() {}

// The library's CodeMirror (instruction editor) measures text with Range boxes, which jsdom
// lacks; answer as jsdom answers for an element: no layout, so no boxes.
if (typeof Range.prototype.getClientRects !== 'function') {
    Range.prototype.getClientRects = () => document.createElement('span').getClientRects()
}
if (typeof Range.prototype.getBoundingClientRect !== 'function') {
    Range.prototype.getBoundingClientRect = () => document.createElement('span').getBoundingClientRect()
}

// React Flow (the graph editor) reads the canvas zoom through DOMMatrixReadOnly
class DOMMatrixReadOnlyStub {
    m22: number
    constructor(transform?: string) {
        const scale = transform?.match(/scale\(([0-9.]+)\)/)?.[1]
        this.m22 = scale !== undefined ? Number(scale) : 1
    }
}
Object.defineProperty(window, 'DOMMatrixReadOnly', { writable: true, configurable: true, value: DOMMatrixReadOnlyStub })

beforeEach(() => {
    resetAuth0State()
    setPhoneWidth(false)
    localStorage.clear()
})

afterEach(() => {
    cleanup()
})
