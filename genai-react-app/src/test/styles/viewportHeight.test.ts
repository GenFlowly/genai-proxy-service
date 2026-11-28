import fs from 'fs'
import path from 'path'

const SRC = path.resolve(__dirname, '../..')

function stylesheets(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) return stylesheets(full)
        return /\.s?css$/.test(entry.name) ? [full] : []
    })
}

// UA-23 / UA-27: in Safari 100vh is the LARGE viewport, taller than the screen
// while the toolbar shows: phone pages scrolled with nothing to show and the
// iPad page ran under the fixed footer
describe('page heights', () => {
    test('no page sizes itself to 100vh; they use --app-viewport-height', () => {
        const offenders = stylesheets(SRC)
            .filter(file => !file.endsWith('App.css')) // CRA's unused starter styles
            .flatMap(file =>
                fs.readFileSync(file, 'utf8')
                    .split('\n')
                    .map((line, i) => ({ line: line.trim(), at: `${path.relative(SRC, file)}:${i + 1}` }))
                    .filter(({ line }) => /^(min-|max-)?height:.*\b100vh\b/.test(line))
                    .map(({ at, line }) => `${at}  ${line}`)
            )

        expect(offenders).toEqual([])
    })

    test('the variable is the small viewport on phones and tablets, the dynamic one on desktop', () => {
        const global = fs.readFileSync(path.join(SRC, 'styles/index.scss'), 'utf8')

        expect(global).toMatch(/--app-viewport-height: 100vh;/)
        expect(global).toMatch(/@supports \(height: 100dvh\) \{\s*--app-viewport-height: 100dvh;/)
        expect(global).toMatch(
            /@media \(max-width: \$breakpoint-tablet\) \{\s*@supports \(height: 100svh\) \{\s*--app-viewport-height: 100svh;/
        )
    })
})
