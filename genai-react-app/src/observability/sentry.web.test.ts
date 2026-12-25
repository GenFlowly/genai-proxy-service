import * as Sentry from '@sentry/react'
import { reportReplyRecoveryFailed, webEvent, webSentryOptions } from './sentry'
import { ServerMessageError } from '../utils/serverMessage'
import { StreamGenerationError } from '../services/generateTextStreamService'
import { ReplyRecoveryFailed } from '../services/followRunService'
import { MemoryApiError } from '../services/memoriesService'

jest.mock('@genflowly/component-library', () => ({
    ...jest.requireActual('@genflowly/component-library'),
    setErrorBoundaryReporter: jest.fn(),
}))

// What a person wrote and what a vendor echoed back: neither may reach Sentry.
const PHI = 'Patient Jane Roe, DOB 1961-04-02, hepatitis C'
const KEY = ['sk', 'proj', 'Q'.repeat(12), '7'.repeat(12)].join('-')

/** The website's reports, with its own options and console capture, through a transport that keeps each envelope. */
describe('Sentry on the website', () => {
    const sent: string[] = []

    beforeAll(() => {
        jest.spyOn(console, 'error').mockImplementation(() => {})
        jest.spyOn(console, 'warn').mockImplementation(() => {})
        const options = webSentryOptions('https://public@o1.ingest.us.sentry.io/2', 'test')
        Sentry.init({
            ...options,
            tracesSampleRate: 0,
            integrations: [
                Sentry.captureConsoleIntegration({ levels: ['error'] }),
                Sentry.breadcrumbsIntegration({ console: true, dom: false, fetch: false, history: false, xhr: false }),
            ],
            transport: transportOptions => Sentry.createTransport(transportOptions, async request => {
                sent.push(typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body))
                return { statusCode: 200 }
            }),
        })
    })

    beforeEach(() => {
        sent.length = 0
    })

    afterAll(async () => {
        await Sentry.close()
        jest.restoreAllMocks()
    })

    const eventEnvelopes = () => sent.filter(envelope => JSON.parse(envelope.split('\n')[1]).type === 'event')
    const events = () => eventEnvelopes().map(envelope => JSON.parse(envelope.split('\n')[2]))

    test("a console.error of a server's refusal sends the line and the code, not the reply or the arguments", async () => {
        console.warn('Retrying the share of', PHI)
        console.error('Failed to share the conversation:', new ServerMessageError(`Can't share "${PHI}"`, 403, 'CONTENT_BLOCKED'), { draft: PHI })
        await Sentry.flush(2_000)

        expect(eventEnvelopes()).toHaveLength(1)
        const [event] = events()
        expect(event.exception.values[0]).toMatchObject({ type: 'ServerMessageError', value: 'CONTENT_BLOCKED' })
        expect(event.extra?.arguments).toBeUndefined()
        expect(event.breadcrumbs.map((b: { message: string }) => b.message)).toContain('Retrying the share of')
        for (const leak of [PHI, 'Jane', 'hepatitis']) expect(sent.join('\n')).not.toContain(leak)
    })

    test('a console.error without an error sends only its own line', async () => {
        console.error('Could not save the memory', { text: PHI })
        await Sentry.flush(2_000)

        const [event] = events()
        expect(event.message).toBe('Could not save the memory')
        expect(sent.join('\n')).not.toContain(PHI)
    })

    test("a vendor's words relayed mid-stream never leave, a reply recovery keeps the server's code", async () => {
        console.error(new StreamGenerationError(`Incorrect API key provided: ${KEY}`))
        reportReplyRecoveryFailed(new ReplyRecoveryFailed(new StreamGenerationError(`Echo: ${PHI}`)))
        reportReplyRecoveryFailed(new ReplyRecoveryFailed(new ServerMessageError(PHI, 429, 'PAYGO_LIMIT_REACHED')))
        console.error(new MemoryApiError(409, `Memory "${PHI}" changed meanwhile`))
        await Sentry.flush(2_000)

        expect(events().map(e => e.exception.values[e.exception.values.length - 1].value)).toEqual([
            '',
            'Reply recovery gave up',
            'Reply recovery gave up: PAYGO_LIMIT_REACHED',
            'HTTP 409',
        ])
        for (const envelope of sent) for (const leak of [PHI, KEY]) expect(envelope).not.toContain(leak)
    })

    test("the app's own errors keep their text", async () => {
        console.error(new TypeError("Cannot read properties of undefined (reading 'map')"))
        await Sentry.flush(2_000)

        expect(events()[0].exception.values[0].value).toBe("Cannot read properties of undefined (reading 'map')")
    })
})

describe('webEvent', () => {
    test('a reply text Sentry cut short is still recognised and replaced', () => {
        const error = new ServerMessageError(`${PHI} `.repeat(20), 400, 'PROMPT_TOO_LONG')
        const event = webEvent(
            { type: undefined, exception: { values: [{ type: 'ServerMessageError', value: `${error.message.slice(0, 247)}...` }] } },
            { originalException: error },
        )
        expect(event.exception?.values?.[0].value).toBe('PROMPT_TOO_LONG')
    })

    test('an event that is no console capture keeps its extras', () => {
        const event = webEvent({ type: undefined, extra: { where: 'test' }, message: 'kept' })
        expect(event).toEqual({ type: undefined, extra: { where: 'test' }, message: 'kept' })
    })
})
