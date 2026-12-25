/** Characters a command line can hide (controls, joiners, direction marks), spelled out where shown. */
function isHidden(code: number): boolean {
    return code <= 0x1f
        || (code >= 0x7f && code <= 0x9f)
        || code === 0xad || code === 0x61c || code === 0x180e
        || (code >= 0x200b && code <= 0x200f)
        || (code >= 0x2028 && code <= 0x202e)
        || (code >= 0x2060 && code <= 0x206f)
        || code === 0xfeff
}

/** A word as a shell would read it back: plain when it is safe, else single-quoted; hidden characters spelled out. */
function shellWord(word: string): string {
    const shown = Array.from(word)
        .map(char => {
            const code = char.codePointAt(0) ?? 0
            return isHidden(code) ? `\\u{${code.toString(16).padStart(4, '0')}}` : char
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
