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
})
