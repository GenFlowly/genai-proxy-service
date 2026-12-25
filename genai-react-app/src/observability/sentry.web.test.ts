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
                Sentry.breadcrumbsIntegration({ console: true, dom: true, fetch: false, history: false, xhr: false }),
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

    test("a click is named by the element's tag, test id and role, never its title, label or alt text", async () => {
        document.body.innerHTML = `
            <div class="memories">
                <button data-testid="memory-card" role="link" title="${PHI}" aria-label="${PHI}">${PHI}</button>
                <img alt="${PHI}" src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" />
            </div>`
        ;(document.querySelector('button') as HTMLButtonElement).click()
        ;(document.querySelector('img') as HTMLImageElement).click()
        console.error('Opened a memory')
        await Sentry.flush(2_000)

        const clicks = events()[0].breadcrumbs.filter((b: { category: string }) => b.category === 'ui.click')
        expect(clicks.map((b: { message: string }) => b.message)).toEqual(['button[data-testid="memory-card"][role="link"]', 'img'])
        expect(sent.join('\n')).not.toContain('Jane')
        document.body.innerHTML = ''
    })

    test('an error passed to console.warn is named by its class and code in the breadcrumb', async () => {
        console.warn('Retrying the save:', new ServerMessageError(`Memory "${PHI}" changed`, 409, 'MEMORY_CHANGED'), { text: PHI })
        console.error('Gave up')
        await Sentry.flush(2_000)

        const warnings = events()[0].breadcrumbs.filter((b: { level: string }) => b.level === 'warning')
        expect(warnings[warnings.length - 1].message).toBe('Retrying the save: ServerMessageError: MEMORY_CHANGED')
        expect(sent.join('\n')).not.toContain('Jane')
    })

    test("an error caused by a server's refusal reports the refusal by its code, and a JSON parse error without its text", async () => {
        Sentry.captureException(new Error('The share failed', { cause: new ServerMessageError(`Can't share "${PHI}"`, 403, 'CONTENT_BLOCKED') }))
        let parseError: unknown
        try {
            JSON.parse(`${PHI} is not JSON`)
        } catch (e) {
            parseError = e
        }
        console.error('Could not read the saved draft', parseError)
        await Sentry.flush(2_000)

        const [caused, parsed] = events()
        expect(caused.exception.values.map((v: { value: string }) => v.value).sort()).toEqual(['CONTENT_BLOCKED', 'The share failed'])
        expect(parsed.exception.values[0]).toMatchObject({ type: 'SyntaxError', value: '' })
        expect(sent.join('\n')).not.toContain('Jane')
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
