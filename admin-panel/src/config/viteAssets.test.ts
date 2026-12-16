import { describe, expect, it } from 'vitest'
import { assetsInlineLimit } from '../../vite.config'

describe('assetsInlineLimit', () => {
    it('never inlines an SVG, so Icon gets a file URL it can put in url()', () => {
        expect(assetsInlineLimit('/src/assets/icons/info.svg')).toBe(false)
    })

    it('leaves other assets to the default limit', () => {
        expect(assetsInlineLimit('/src/assets/icons/logo.png')).toBeUndefined()
    })
})
