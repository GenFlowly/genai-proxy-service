import { describe, expect, it } from 'vitest'
import bundle from '@genflowly/component-library/dist/bundle.js?raw'
import i18n from './i18n'

/** Every key the installed component library asks for, as its bundle spells it, in the namespaces the panel provides. */
function libraryKeys(): string[] {
    const namespaces = Object.keys(i18n.getResourceBundle('en', 'translation')).join('|')
    const pattern = new RegExp(`["'\`]((?:${namespaces})\\.[A-Za-z0-9_.]+)["'\`]`, 'g')
    return Array.from(new Set(Array.from(bundle.matchAll(pattern), (match) => match[1])))
}

/** Every key the panel translates. */
function panelKeys(): string[] {
    const flatten = (node: unknown, prefix: string): string[] =>
        node && typeof node === 'object'
            ? Object.entries(node).flatMap(([key, value]) => flatten(value, `${prefix}${key}.`))
            : [prefix.slice(0, -1)]
    return flatten(i18n.getResourceBundle('en', 'translation'), '')
}

/**
 * Whether the panel translates a key: itself, a plural one through its forms, or one the library
 * completes as it runs ("conversation.activity.phase." + the phase) through the keys it starts.
 */
const translates = (key: string): boolean =>
    i18n.exists(key) || i18n.exists(key, { count: 2 }) || panelKeys().some((known) => known.startsWith(key) && known !== key)

describe("the component library's text", () => {
    it('finds the keys the library asks for, the button groups’ option label and the thinking panel’s text among them', () => {
        expect(libraryKeys()).toContain('common.pillButtonGroup.toggleOption')
        expect(libraryKeys()).toContain('conversation.activity.beat.answer')
    })

    it('has a translation here for every key the library asks for in the panel’s namespaces', () => {
        expect(libraryKeys().filter((key) => !translates(key))).toEqual([])
    })
})
