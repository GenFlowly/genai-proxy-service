import fs from 'fs'
import path from 'path'
import en from '../i18n/locales/en/translation.json'
import { serverMessageText } from './serverMessage'

const repo = path.resolve(__dirname, '../../..')

/** Every code the server can send: the proxy's message enums and the retrieval server's catalogs. */
function serverCodes(): string[] {
    const kotlinDir = path.join(repo, 'genai-proxy-server/src/main/kotlin/messages')
    const kotlin = fs
        .readdirSync(kotlinDir)
        .map((file) => fs.readFileSync(path.join(kotlinDir, file), 'utf8'))
        .filter((text) => text.includes(') : ServerMessage {'))
        .flatMap((text) => Array.from(text.matchAll(/^ {4}([A-Z][A-Z0-9_]+)\(/gm), (m) => m[1]))
    const retrieval = ['retrieval-server/graph/messages.py', 'retrieval-server/graph_tools/messages.py']
        .map((file) => fs.readFileSync(path.join(repo, file), 'utf8'))
        .flatMap((text) => Array.from(text.matchAll(/^ {4}"([A-Z][A-Z0-9_]+)":/gm), (m) => m[1]))
    return [...kotlin, ...retrieval]
}

describe('serverMessageText', () => {
    it("shows the app's wording of a known code, with its params", () => {
        expect(
            serverMessageText({
                error: 'Project name must be at most 100 characters',
                code: 'PROJECT_NAME_TOO_LONG',
                params: { max: '100' },
            })
        ).toBe('Project name must be at most 100 characters')
    })

    it("puts the vendor's own words after the message", () => {
        expect(
            serverMessageText({
                error: 'Rate limit or quota exceeded (openai): slow down',
                code: 'TURN_RATE_LIMIT',
                params: { provider: 'openai' },
                detail: 'slow down',
            })
        ).toBe('Rate limit or quota exceeded (openai): slow down')
    })

    it("falls back to the server's English for a code this app doesn't know", () => {
        expect(serverMessageText({ error: 'Something new', code: 'NOT_A_CODE_YET' })).toBe('Something new')
    })

    it('falls back to the caller text when the response says nothing', () => {
        expect(serverMessageText(null, 'Save failed')).toBe('Save failed')
        expect(serverMessageText({}, 'Save failed')).toBe('Save failed')
    })

    it('fills a literal example the template keeps out of its own placeholders', () => {
        expect(
            serverMessageText({
                code: 'TOOL_REQUEST_FIELD_VALUE_NOT_TEXT',
                params: { field: 'query', key: 'limit', argsLimitExample: '{{args.limit}}' },
            })
        ).toBe('Tool request \'query.limit\' must be a text value — templates such as "{{args.limit}}" are strings.')
    })
})

describe('serverMessages in translation.json', () => {
    const translated = Object.keys((en as { serverMessages: Record<string, string> }).serverMessages)

    it('has text for every code the server sends', () => {
        const missing = serverCodes().filter((code) => !translated.includes(code))
        expect(missing).toEqual([])
    })

    it('has no text for a code the server no longer sends', () => {
        const codes = new Set(serverCodes())
        expect(translated.filter((code) => !codes.has(code))).toEqual([])
    })
})
