import fs from 'fs'
import path from 'path'
import en from '../i18n/locales/en/translation.json'
import type { ActivityEvent } from '@genflowly/component-library'
import { bridgeErrorText, featureName, localTime, serverMessageText, translatedActivity, translatedIssue } from './serverMessage'

const repo = path.resolve(__dirname, '../../..')

/**
 * Every code the server can send: the proxy's message enums, the retrieval server's catalogs,
 * and what the Mac app sends in its place: its facade codes (desktop-app/src/facade/types.ts)
 * the codes a coding-only turn ends with on the Mac (orchestrator/messages.ts TURN_MESSAGES),
 * why a run left a server out (mcp-bridge/host.ts LEFT_OUT_MESSAGES), and why "Sync this Mac" was
 * refused over a key (sync/syncError.ts KEYS_REFUSED); and the search that failed (SearchModels.kt), whose other code,
 * SEARCH_NOT_CONFIGURED, is shown in the words of its reason (services/searchError.ts).
 */
function serverCodes(): string[] {
    const kotlinDir = path.join(repo, 'genai-proxy-server/src/main/kotlin/messages')
    const kotlin = fs
        .readdirSync(kotlinDir)
        .map((file) => fs.readFileSync(path.join(kotlinDir, file), 'utf8'))
        .filter((text) => text.includes(') : ServerMessage {'))
        .flatMap((text) => Array.from(text.matchAll(/^ {4}([A-Z][A-Z0-9_]+)\(/gm), (m) => m[1]))
    const retrieval = ['genai-engine/engine/graph/messages.py', 'genai-engine/engine/graph_tools/messages.py']
        .map((file) => fs.readFileSync(path.join(repo, file), 'utf8'))
        .flatMap((text) => Array.from(text.matchAll(/^ {4}"([A-Z][A-Z0-9_]+)":/gm), (m) => m[1]))
    const search = fs.readFileSync(path.join(repo, 'genai-proxy-server/src/main/kotlin/models/api/SearchModels.kt'), 'utf8')
    const searchCodes = Array.from(search.matchAll(/const val UNAVAILABLE = "([A-Z_]+)"/g), (m) => m[1])
    const facade = fs.readFileSync(path.join(repo, 'desktop-app/src/facade/types.ts'), 'utf8')
    const sync = fs.readFileSync(path.join(repo, 'desktop-app/src/sync/syncError.ts'), 'utf8')
    const facadeCodes = Array.from(`${facade}\n${sync}`.matchAll(/^ {2}([A-Z][A-Z0-9_]+): '\1',$/gm), (m) => m[1])
    const turns = fs.readFileSync(path.join(repo, 'desktop-app/src/facade/orchestrator/messages.ts'), 'utf8')
    const turnBlock = turns.slice(turns.indexOf('export const TURN_MESSAGES'), turns.indexOf('\n};', turns.indexOf('export const TURN_MESSAGES')))
    const turnCodes = Array.from(turnBlock.matchAll(/^ {2}([A-Z][A-Z0-9_]+):/gm), (m) => m[1])
    const host = fs.readFileSync(path.join(repo, 'desktop-app/src/runner/mcp-bridge/host.ts'), 'utf8')
    const leftOut = host.slice(host.indexOf('export const LEFT_OUT_MESSAGES'), host.indexOf('\n} as const;', host.indexOf('export const LEFT_OUT_MESSAGES')))
    const leftOutCodes = Array.from(leftOut.matchAll(/^ {2}([A-Z][A-Z0-9_]+):/gm), (m) => m[1])
    return [...kotlin, ...retrieval, ...facadeCodes, ...turnCodes, ...leftOutCodes, ...searchCodes]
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

    it("names a refusal's feature in the app's words, and keeps a feature it has no name for", () => {
        expect(serverMessageText({ code: 'LOGIN_REQUIRED', params: { feature: 'llm-steps' } })).toBe('Sign in to use agents with LLM steps.')
        expect(serverMessageText({ code: 'OFFLINE', params: { feature: 'connectors' } })).toBe("Unbiase AI can't be reached right now, and connectors needs it.")
        expect(serverMessageText({ code: 'LOGIN_REQUIRED', params: { feature: 'time-travel' } })).toBe('Sign in to use time-travel.')
        expect(featureName('memories')).toBe('memories')
        expect(featureName('nothing-known')).toBe('nothing-known')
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

describe('PAYGO refusals', () => {
    const resetsAt = '2026-12-17T00:00:00Z'

    it('shows a FREE limit with its reset in local time', () => {
        expect(serverMessageText({ error: 'x', code: 'LIMIT_REACHED', params: { cap: 'daily_usd', resetsAt } }))
            .toBe(`You've reached the free plan's usage limit. It resets at ${localTime(resetsAt)}.`)
    })

    it('shows no provider available in the app\'s wording', () => {
        expect(serverMessageText({ error: 'x', code: 'NO_PLATFORM_KEY' }))
            .toBe('No AI provider is available for this request right now. Try again later.')
    })
})

describe('localTime', () => {
    const at = (iso: string) => new Date(iso)

    it('shows the time alone on the same local day, and the date too on another', () => {
        const instant = at('2026-12-17T00:00:00Z')
        const sameDay = new Date(instant.getFullYear(), instant.getMonth(), instant.getDate(), 12)
        const dayBefore = new Date(instant.getFullYear(), instant.getMonth(), instant.getDate() - 1, 12)

        expect(localTime('2026-12-17T00:00:00Z', sameDay)).toBe(instant.toLocaleString(undefined, { hour: 'numeric', minute: '2-digit' }))
        expect(localTime('2026-12-17T00:00:00Z', dayBefore))
            .toBe(instant.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }))
    })

    it('reads a zone-less server time as UTC, and keeps text that is no time', () => {
        expect(localTime('2026-12-17T00:00:00', at('2026-12-01T00:00:00Z'))).toBe(localTime('2026-12-17T00:00:00Z', at('2026-12-01T00:00:00Z')))
        expect(localTime('soon')).toBe('soon')
    })
})

describe('translatedIssue', () => {
    it("shows an issue's code in the app's wording and keeps where it is", () => {
        const issue = { stepId: 'answer', line: 4, message: 'x', code: 'AGENT_MAX_ITERATIONS_OUT_OF_RANGE', params: { maxIterations: '0' } }
        expect(translatedIssue(issue)).toEqual({ ...issue, message: 'maxIterations must be between 1 and 100 (got 0).' })
    })

    it("keeps the server's English for a code this app doesn't know, or none", () => {
        expect(translatedIssue({ message: 'Something new', code: 'NOT_A_CODE_YET' }).message).toBe('Something new')
        expect(translatedIssue({ message: 'Bad.' })).toEqual({ message: 'Bad.' })
    })
})

describe('translatedActivity', () => {
    const failedStep = {
        v: 2, at: 900, type: 'step.end', id: 'answer', kind: 'llm', node: 'answer', name: 'Answer', error: 'x',
        error_code: 'TURN_RATE_LIMIT', error_params: { provider: 'openai' }, error_detail: 'slow down',
    } as unknown as ActivityEvent

    it("shows a failed step's code in the app's wording, the detail after it", () => {
        expect(translatedActivity(failedStep)).toMatchObject({ error: 'Rate limit or quota exceeded (openai): slow down' })
    })

    it("shows a failed branch's code in the app's wording", () => {
        const branch = {
            v: 2, at: 900, type: 'step.branch', node: 'each', name: 'Each', branch: 2, label: 'B', status: 'failed',
            duration_ms: 10, error: 'x', error_code: 'TURN_CONNECTION_LOST',
        } as unknown as ActivityEvent
        expect(translatedActivity(branch)).toMatchObject({ error: 'Connection to the retrieval server was lost mid-response.' })
    })

    it("shows a run notice's name and summary in the app's wording (RUN_PAUSED_FOR_SLEEP)", () => {
        const start = { v: 2, at: 900, type: 'step.start', id: 'sleep-4', kind: 'llm', node: '__run__', name: 'x', name_code: 'RUN_PAUSED_FOR_SLEEP', summary_code: 'RUN_RESUMED_AFTER_SLEEP' } as unknown as ActivityEvent
        const end = { ...start, type: 'step.end', outcome: 'output', summary: 'y' } as unknown as ActivityEvent
        expect(translatedActivity(start)).toMatchObject({ name: 'Paused while this Mac slept' })
        expect(translatedActivity(end)).toMatchObject({ name: 'Paused while this Mac slept', summary: 'Picking up where it left off.' })
    })

    it("keeps the server's English for a code this app doesn't know, and leaves uncoded events as they are", () => {
        const unknown = { ...failedStep, error: 'Something new', error_code: 'NOT_A_CODE_YET' } as ActivityEvent
        expect(translatedActivity(unknown)).toMatchObject({ error: 'Something new' })
        const plain = { v: 2, at: 0, type: 'step.end', id: 'a', kind: 'llm', node: 'a', name: 'A', error: 'Boom' } as ActivityEvent
        expect(translatedActivity(plain)).toBe(plain)
    })
})

describe('bridgeErrorText', () => {
    it('names the keys a refused "Sync this Mac" is about, and says no more than the app knows', () => {
        const refused = (message: string) => bridgeErrorText(new Error(`Error invoking remote method 'unbiase:attach-local-data': Error: ${message}`), 'fallback')
        expect(refused('{"keys":"Jira, {My} \\"Wiki\\""} ATTACH_KEYS_UNREADABLE')).toBe(
            'Nothing was synced, because this Mac can\'t read the key for Jira, {My} "Wiki". Try again. If that doesn\'t help, sign out, then type the key again or remove it.'
        )
        expect(refused('{"keys":"Jira"} ATTACH_KEYS_CHANGED')).toBe('Nothing was synced: the account now has its own key for Jira. Look at the question again, then choose Sync.')
        expect(refused('{broken} PARTITION_BUSY')).toBe('Runs are still going on this Mac. Let them finish or stop them, then try again.')
        expect([refused('SOME_CODE_THIS_APP_LACKS'), refused("A key can't be read now.")]).toEqual(['fallback', 'fallback'])
    })
})

describe('serverMessages in translation.json', () => {
    const translated = Object.keys((en as { serverMessages: Record<string, string> }).serverMessages)

    it('has text for every code the server sends', () => {
        const missing = serverCodes().filter((code) => !translated.includes(code))
        expect(missing).toEqual([])
    })

    it("has text for the codes a coding-only turn ends with on the Mac", () => {
        expect(serverCodes()).toEqual(expect.arrayContaining(['CODING_AGENT_APPROVAL_NEEDED', 'CODING_AGENT_PROMPT_TOO_LONG', 'CODING_AGENT_TIME_LIMIT', 'TURN_FAILED']))
        expect(serverMessageText({ code: 'CODING_AGENT_APPROVAL_NEEDED' })).toBe(
            'Nobody answered on the Mac. Open this run once on the Mac and choose what the coding agent may do there.'
        )
    })

    it("says why a run left a connector at a private address out, and how to allow it", () => {
        expect(serverCodes()).toEqual(expect.arrayContaining(['CONNECTOR_ADDRESS_NOT_ALLOWED', 'CONNECTOR_LEFT_OUT_NOT_ALLOWED', 'LOCAL_MCP_SERVER_NOT_ALLOWED', 'LOCAL_MCP_SERVER_TOO_LONG']))
        expect(serverMessageText({ code: 'CONNECTOR_LEFT_OUT_NOT_ALLOWED', params: { name: 'NAS', address: 'https://nas.local' } })).toBe(
            "NAS is left out of this run: https://nas.local leads to a private address and wasn't allowed on this Mac. Run it again at this Mac and choose Allow."
        )
    })

    it("says why a connector's key wasn't sent, and how to allow it (UA-663)", () => {
        expect(serverCodes()).toEqual(expect.arrayContaining(['CONNECTOR_KEY_NOT_ALLOWED', 'CONNECTOR_LEFT_OUT_KEY_NOT_ALLOWED']))
        expect(serverMessageText({ code: 'CONNECTOR_KEY_NOT_ALLOWED', params: { address: 'https://mcp.example.com' } })).toBe(
            "The connector's key wasn't sent to https://mcp.example.com, because that wasn't allowed on this Mac. Try again, and choose Allow in the window the Mac app opens."
        )
        expect(serverMessageText({ code: 'CONNECTOR_LEFT_OUT_KEY_NOT_ALLOWED', params: { name: 'Wiki', address: 'https://mcp.example.com' } })).toBe(
            "Wiki is left out of this run: sending its key to https://mcp.example.com wasn't allowed on this Mac. Run it again at this Mac and choose Allow."
        )
    })

    it("is the iPhone app's text too, code for code", () => {
        const strings = fs.readFileSync(path.join(repo, 'IOS App/AI Wrapper/en.lproj/Localizable.strings'), 'utf8')
        const iPhone = Array.from(strings.matchAll(/^"serverMessages\.([A-Z0-9_]+)" = "((?:[^"\\]|\\.)*)";$/gm), ([, code, text]) => [
            code,
            text.replace(/\\(.)/g, (_, escaped) => (escaped === 'n' ? '\n' : escaped)),
        ])
        expect(Object.fromEntries(iPhone)).toEqual(en.serverMessages)
    })

    it('has no text for a code the server no longer sends', () => {
        const codes = new Set(serverCodes())
        expect(translated.filter((code) => !codes.has(code))).toEqual([])
    })
})
