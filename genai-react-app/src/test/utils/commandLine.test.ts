import { commandLine } from '../../utils/commandLine'

describe('commandLine', () => {
    test('writes each word as a shell reads it back, as the Mac app shows it when it asks', () => {
        expect(commandLine('npx', ['-y', '@playwright/mcp@latest'])).toBe('npx -y @playwright/mcp@latest')
        expect(commandLine('/usr/local/bin/my server', ['a b', '', "it's"])).toBe(`'/usr/local/bin/my server' 'a b' '' 'it'\\''s'`)
    })

    test('spells out a character that would hide part of the line', () => {
        expect(commandLine('sh', ['-c', 'echo ok‮; rm -rf ~', 'x\u0007', '­', '﻿'])).toBe(
            "sh -c 'echo ok\\u{202e}; rm -rf ~' 'x\\u{0007}' '\\u{00ad}' '\\u{feff}'"
        )
    })

    test('spells out blanks, ignorable characters and marks piled on a letter, and leaves writing alone', () => {
        // The cases of desktop-app/test/main/page.test.ts: the page shows what the Mac app's dialog showed
        expect(commandLine('a\u2800b\u00a0c\u3164d\u20dd', [])).toBe("'a\\u{2800}b\\u{00a0}c\\u{3164}d\\u{20dd}'")
        expect(commandLine(`a${'\u0301'.repeat(4)}`, [])).toBe("'a\u0301\u0301\\u{0301}\\u{0301}'")
        expect(commandLine('/Users/jose\u0301/日本語', [])).toBe("'/Users/jose\u0301/日本語'")
    })
})
