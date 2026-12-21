import { describe, expect, it } from 'vitest'
import bundle from '@genflowly/component-library/dist/bundle.js?raw'
import i18n from './i18n'

/** Every key the installed component library asks for, as its bundle spells it, in the namespaces the panel provides. */
function libraryKeys(): string[] {
    const namespaces = Object.keys(i18n.getResourceBundle('en', 'translation')).join('|')
    const pattern = new RegExp(`["'\`]((?:${namespaces})\\.[A-Za-z0-9_.]+)["'\`]`, 'g')
    return Array.from(new Set(Array.from(bundle.matchAll(pattern), (match) => match[1])))
}

/** Whether the panel translates a key, a plural one through its forms. */
const translates = (key: string): boolean => i18n.exists(key) || i18n.exists(key, { count: 2 })

describe("the component library's text", () => {
    it('finds the keys the library asks for, the button groups’ option label among them', () => {
        expect(libraryKeys()).toContain('common.pillButtonGroup.toggleOption')
    })

    it('has a translation here for every key the library asks for in the panel’s namespaces', () => {
        expect(libraryKeys().filter((key) => !translates(key))).toEqual([])
    })
})
