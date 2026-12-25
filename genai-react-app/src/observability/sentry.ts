import * as Sentry from '@sentry/react'
import type { Breadcrumb } from '@sentry/react'
import type { ErrorInfo } from 'react'
import { setErrorBoundaryReporter } from '@genflowly/component-library'
import { createRoutesFromChildren, matchRoutes, useLocation, useNavigationType } from 'react-router'
import { config } from '../config/env'
import { crashReportsBridge, MacCrashReportsBridge } from '../utils/macBridge'

/** Times one streamed reply, from sending the request to the end of the stream. */
export interface ReplyTiming {
    /** Marks the reply's first text; later calls are ignored. */
    firstToken(): void
}

/**
 * Crash, error and performance reporting. Off when no DSN is configured, which
 * is every build but production. The privacy policy describes what is sent, so
 * a change to what this collects needs a matching policy change.
 */
export function startSentry(): void {
    const { dsn, release } = config.sentry
    if (!dsn) return
    const mac = crashReportsBridge()
    if (mac) {
        startMacSentry(dsn, release, mac)
        return
    }
    Sentry.init(webSentryOptions(dsn, release))
    // Covers the library's own boundaries too, such as the one around each reply.
    setErrorBoundaryReporter(reportRenderError)
}

/** The website's Sentry options. */
export function webSentryOptions(dsn: string, release: string): Sentry.BrowserOptions {
    return {
        dsn,
        environment: process.env.NODE_ENV,
        release: release || undefined,
        integrations: [
            Sentry.reactRouterBrowserTracingIntegration({ useLocation, useNavigationType, createRoutesFromChildren, matchRoutes }),
            Sentry.httpClientIntegration(),
            // Every console.error in the app and the component library, such
            // as a failed attachment upload, becomes an event; errors nothing
            // catches are reported by the default integrations.
            Sentry.captureConsoleIntegration({ levels: ['error'] }),
        ],
        tracesSampleRate: 1,
        // Request bodies hold prompts; query strings hold search terms and signed S3 links.
        dataCollection: {
            userInfo: false,
            cookies: false,
            httpHeaders: false,
            httpBodies: [],
            urlQueryParams: false,
        },
        beforeBreadcrumb: scrubBreadcrumb,
        beforeSend: webEvent,
    }
}

/**
 * The page inside the Mac app (UA-627): errors only, handed to the Mac app over the bridge, which honours
 * Settings › Privacy › Send crash reports, scrubs every event again and sends it with its own (the page's
 * CSP allows no other address). No tracing, no console or network breadcrumbs, no request or user, and an
 * error's text only when it is one of our message codes.
 */
function startMacSentry(dsn: string, release: string, bridge: MacCrashReportsBridge): void {
    Sentry.init({
        dsn,
        environment: process.env.NODE_ENV,
        release: release || undefined,
        defaultIntegrations: false,
        integrations: [
            Sentry.globalHandlersIntegration(),
            Sentry.browserApiErrorsIntegration(),
            Sentry.linkedErrorsIntegration(),
            Sentry.dedupeIntegration(),
        ],
        dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
        transport: options => Sentry.createTransport(options, async request => {
            const body = typeof request.body === 'string' ? request.body : new TextDecoder().decode(request.body)
            await bridge.sendCrashReport(body)
            return { statusCode: 200 }
        }),
        beforeBreadcrumb: () => null,
        beforeSend: macEvent,
    })
    setErrorBoundaryReporter(reportRenderError)
}

const CODE = /^[A-Z][A-Z0-9_]{2,63}$/
const DROPPED_FOR_MAC = ['request', 'user', 'extra', 'breadcrumbs', 'server_name']

/** What of a page event goes to the Mac app: its type and frames, a code when the text is one. */
export function macEvent<E extends Sentry.ErrorEvent>(event: E): E {
    const kept = { ...event } as Record<string, unknown>
    for (const key of DROPPED_FOR_MAC) delete kept[key]
    return {
        ...kept,
        message: event.message && CODE.test(event.message) ? event.message : undefined,
        exception: event.exception && {
            values: event.exception.values?.map(value => ({
                type: value.type,
                value: value.value && CODE.test(value.value) ? value.value : '',
                mechanism: value.mechanism && { type: value.mechanism.type, handled: value.mechanism.handled },
                stacktrace: value.stacktrace && {
                    frames: value.stacktrace.frames?.map(({ filename, function: fn, lineno, colno, in_app }) => ({ filename: filename?.split('?')[0], function: fn, lineno, colno, in_app })),
                },
            })),
        },
    } as E
}

// Errors the app builds from a server's reply whose class carries no status or code of its own.
const SERVER_REPLY_ERRORS = new Set(['StreamGenerationError', 'EmbeddingModelLockedError'])

/**
 * The text an error built from a server's reply is reported with: its message code, else its
 * HTTP status, else nothing, never the reply's words. Null for any other error, whose text stays.
 */
function serverReplyReading(error: unknown): string | null {
    if (!(error instanceof Error)) return null
    const { code, status, underlying } = error as { code?: unknown; status?: unknown; underlying?: unknown }
    if (error.name === 'ReplyRecoveryFailed') {
        const reading = serverReplyReading(underlying)
        return reading ? `Reply recovery gave up: ${reading}` : 'Reply recovery gave up'
    }
    if (typeof code !== 'string' && typeof status !== 'number' && !SERVER_REPLY_ERRORS.has(error.name)) return null
    if (typeof code === 'string' && CODE.test(code)) return code
    if (typeof status === 'number') return `HTTP ${status}`
    return ''
}

/** What a console call is reported with: the line the code wrote (its first argument), never the values after it. */
function consoleLine(consoleArguments: unknown): string {
    return Array.isArray(consoleArguments) && typeof consoleArguments[0] === 'string' ? consoleArguments[0] : ''
}

const TRUNCATED = '...'

/**
 * What of a website event goes to Sentry (UA-727, UA-715): a console.error's own line without the
 * arguments after it (server replies, what the person typed), and an error built from a server's
 * reply as that reply's message code or HTTP status (see [serverReplyReading]).
 */
export function webEvent<E extends Sentry.ErrorEvent>(event: E, hint?: Sentry.EventHint): E {
    const out = { ...event }
    if (out.extra && 'arguments' in out.extra) {
        const { arguments: consoleArguments, ...extra } = out.extra
        out.extra = Object.keys(extra).length > 0 ? extra : undefined
        if (out.message !== undefined) out.message = consoleLine(consoleArguments)
        if (out.logentry) out.logentry = { message: consoleLine(consoleArguments) }
    }
    const original = hint?.originalException
    const reading = serverReplyReading(original)
    if (reading !== null && original instanceof Error && out.exception?.values) {
        const text = original.message
        const isOriginal = (value: string | undefined) =>
            value !== undefined && (value === text || (value.endsWith(TRUNCATED) && text.startsWith(value.slice(0, -TRUNCATED.length))))
        out.exception = {
            ...out.exception,
            values: out.exception.values.map(value => (isOriginal(value.value) ? { ...value, value: reading } : value)),
        }
    }
    return out
}

/** Sends a render error an ErrorBoundary caught, with its component stack. */
export function reportRenderError(error: Error, info: ErrorInfo): void {
    Sentry.captureReactException(error, info)
}

/**
 * A reply whose recovery gave up. Dropped connections themselves are never
 * reported: the reply resumes.
 */
export function reportReplyRecoveryFailed(error: unknown): void {
    Sentry.captureException(error, { tags: { where: 'replyRecoveryFailed' } })
}

const URL_KEYS = ['url', 'from', 'to']

/**
 * Drops console.log/info/debug breadcrumbs, which can print reply text, keeps a
 * console warning's or error's own line without the arguments after it, and
 * strips query strings from URLs.
 */
export function scrubBreadcrumb(breadcrumb: Breadcrumb): Breadcrumb | null {
    if (breadcrumb.category === 'console' && breadcrumb.level !== 'warning' && breadcrumb.level !== 'error') {
        return null
    }
    if (!breadcrumb.data) return breadcrumb
    if (breadcrumb.category === 'console' && 'arguments' in breadcrumb.data) {
        const { arguments: consoleArguments, ...rest } = breadcrumb.data
        return { ...breadcrumb, message: consoleLine(consoleArguments), data: rest }
    }
    const data = { ...breadcrumb.data }
    for (const key of URL_KEYS) {
        if (typeof data[key] === 'string') data[key] = data[key].split('?')[0]
    }
    return { ...breadcrumb, data }
}

/**
 * Runs [run] inside an `ai.reply` span tagged with the vendor and model, and
 * records the time to the first text as an `ai.reply.first_token` child span.
 * A reply that fails or is stopped ends with an error status.
 */
export function timeReply<T>(
    aiConfig: { aiVendor: string; model: string },
    run: (timing: ReplyTiming) => Promise<T>
): Promise<T> {
    const startTime = Date.now()
    return Sentry.startSpan(
        {
            name: 'reply',
            op: 'ai.reply',
            // A reply outlives the page-load span it may start under.
            forceTransaction: true,
            attributes: { 'ai.vendor': aiConfig.aiVendor, 'ai.model': aiConfig.model },
        },
        (reply) => {
            let firstTokenSeen = false
            return run({
                firstToken() {
                    if (firstTokenSeen) return
                    firstTokenSeen = true
                    Sentry.startInactiveSpan({
                        name: 'first token',
                        op: 'ai.reply.first_token',
                        parentSpan: reply,
                        startTime,
                    }).end()
                },
            })
        }
    )
}
