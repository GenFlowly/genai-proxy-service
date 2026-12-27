/**
 * Characters a command line can hide, spelled out where it is shown: controls, joiners, direction
 * marks, blanks that are no space, unassigned and private characters, and enclosing marks. The Mac
 * app's rule (desktop-app/src/main/page.ts HIDDEN).
 */
const HIDDEN = '[\\p{C}\\p{Zl}\\p{Zp}\\p{Me}\\p{Default_Ignorable_Code_Point}\\u2800]|(?! )\\p{Zs}'

/** A word as a shell would read it back: plain when it is safe, else single-quoted; hidden characters spelled out. */
function shellWord(word: string): string {
    // Built here, not at load: the pattern is only ever needed in the Mac app.
    const hidden = new RegExp(`^(?:${HIDDEN})$`, 'u')
    const mark = new RegExp('^\\p{M}$', 'u')
    const chars = Array.from(word)
    const shown = chars
        .map((char, i) => {
            // Two marks on a letter are writing; more cover the lines around it
            const covering = i > 1 && [chars[i - 2], chars[i - 1], char].every(c => mark.test(c))
            if (!covering && !hidden.test(char)) return char
            return `\\u{${(char.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}}`
        })
        .join('')
    if (shown !== '' && /^[A-Za-z0-9_/.,:=@%+-]+$/.test(shown)) return shown
    return `'${shown.replace(/'/g, `'\\''`)}'`
}

/**
 * The program and its arguments as one command line, written the way the Mac app's approval
 * dialog shows it (desktop-app/src/main/jobDialogs.ts commandLine), so Settings shows exactly what
 * was allowed.
 */
export function commandLine(command: string, args: readonly string[]): string {
    return [command, ...args].map(shellWord).join(' ')
}
