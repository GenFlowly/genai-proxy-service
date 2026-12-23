import en from './locales/en/translation.json'

type Tree = { [key: string]: Tree | string }

/** Every string under [node], with its key. */
function strings(node: Tree | string, path: string): [string, string][] {
    if (typeof node === 'string') return [[path, node]]
    return Object.entries(node).flatMap(([key, child]) => strings(child, `${path}.${key}`))
}

// i18next fills {{name}}; a lone {name} would reach the screen as typed.
const SINGLE_BRACE = /(?<!\{)\{[A-Za-z_]+\}(?!\})/

describe("the Instructions page's strings", () => {
    test.each(['instructionsPage', 'versionDraft', 'versionHistory'])('%s fills its placeholders with double braces', namespace => {
        const tree = (en as unknown as Tree)[namespace]
        expect(strings(tree, namespace).filter(([, text]) => SINGLE_BRACE.test(text))).toEqual([])
    })
})
