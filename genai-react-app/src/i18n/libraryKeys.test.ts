import fs from 'fs'
import en from './locales/en/translation.json'

type Tree = { [key: string]: Tree | string }

/** Every key the installed component library asks for, as its bundle spells it, in this app's namespaces. */
function libraryKeys(): string[] {
    const bundle = fs.readFileSync(require.resolve('@genflowly/component-library'), 'utf8')
    const namespaces = Object.keys(en).join('|')
    const pattern = new RegExp(`["'\`]((?:${namespaces})\\.[A-Za-z0-9_.]+)["'\`]`, 'g')
    return Array.from(new Set(Array.from(bundle.matchAll(pattern), (m) => m[1])))
}

/**
 * Whether the app translates a key: the key itself, its plural forms, or, for a key the library
 * finishes at runtime (`stopped${doing}`), a sibling that starts with it.
 */
function translates(key: string): boolean {
    const parts = key.split('.')
    const last = parts.pop()!
    let node: Tree | string = en as Tree
    for (const part of parts) {
        if (typeof node === 'string' || !(part in node)) return false
        node = node[part]
    }
    if (typeof node === 'string') return false
    return last === '' || Object.keys(node).some((sibling) => sibling.startsWith(last))
}

describe("the component library's text", () => {
    it('finds the library bundle and the keys it asks for', () => {
        expect(libraryKeys().length).toBeGreaterThan(100)
    })

    it('has a translation here for every key the library asks for', () => {
        expect(libraryKeys().filter((key) => !translates(key))).toEqual([])
    })
})
