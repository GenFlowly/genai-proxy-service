import * as Sentry from '@sentry/react'
import { config } from '../config/env'
import { macEvent, startSentry } from './sentry'

jest.mock('@genflowly/component-library', () => ({
    setErrorBoundaryReporter: jest.fn(),
}))

const PROMPT = 'Draft the layoff memo for the Lisbon office'
const KEY = ['sk', 'proj', 'Q'.repeat(12), '7'.repeat(12)].join('-')

/** The page's reports in the Mac app (UA-627): through the bridge only, already without the person's words. */
describe('Sentry in the Mac app', () => {
    const sent: string[] = []
    const { dsn } = config.sentry

    beforeAll(() => {
        Object.assign(window, {
            unbiaseCode: {
                version: 3,
                folders: async () => [],
                crashReports: async () => true,
                setCrashReports: async (on: boolean) => on,
                sendCrashReport: async (envelope: string) => {
                    sent.push(envelope)
                    return 1
                },
            },
        })
        config.sentry.dsn = 'https://public@o1.ingest.us.sentry.io/2'
        startSentry()
    })

    afterAll(async () => {
        config.sentry.dsn = dsn
        await Sentry.close()
        delete (window as { unbiaseCode?: unknown }).unbiaseCode
    })

    test("a page error goes to the Mac app over the bridge with its type and frames, not its text, the request or the user", async () => {
        Sentry.setUser({ id: 'user_123', email: 'ana@example.com' })
        Sentry.setExtra('prompt', PROMPT)
        Sentry.addBreadcrumb({ category: 'fetch', message: `POST ${PROMPT}`, data: { url: `/api?key=${KEY}` } })
        Sentry.captureException(new TypeError(`Cannot send ${PROMPT} with ${KEY}`))
        await Sentry.flush(2_000)

        expect(sent).toHaveLength(1)
        const [, header, payload] = sent[0].split('\n')
        expect(JSON.parse(header)).toMatchObject({ type: 'event' })
        const event = JSON.parse(payload)
        expect(event.exception.values[0]).toMatchObject({ type: 'TypeError', value: '' })
        expect(event.exception.values[0].stacktrace.frames.length).toBeGreaterThan(0)
        for (const leak of [PROMPT, KEY, 'user_123', 'ana@example.com', 'Lisbon']) expect(sent[0]).not.toContain(leak)
    })

    test('keeps an error text that is one of our codes', () => {
        const event = macEvent({ type: undefined, message: 'ENGINE_STARTING', exception: { values: [{ type: 'Error', value: 'TOOL_CALL_DENIED' }] } })
        expect(event.message).toBe('ENGINE_STARTING')
        expect(event.exception?.values?.[0].value).toBe('TOOL_CALL_DENIED')
    })
})
