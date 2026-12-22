import { isActivityEvent } from '@genflowly/component-library'
import type { ActivityEvent } from '@genflowly/component-library'
import { endpoints } from '../config/endpoints'
import { apiFetch, apiStream } from '../api/client'
import { serverMessageText } from '../api/messages'

/** The stop reason of a run that was stopped. */
export const STOP_REASON_CANCELLED = 'cancelled'

/** A vendor failure the proxy relayed mid-stream ({"t":"err"}, or a {"t":"done","status":"error"} frame). */
export class StreamGenerationError extends Error {}

/** What a paused durable run asks ({"t":"ai"} frame). */
export interface AwaitingInput {
    type?: string
    node?: string
    prompt?: string
    [k: string]: unknown
}

/** What a Try it run streams, frame by frame. */
export interface TestRunCallbacks {
    onDelta: (chunk: string) => void
    /** The text so far was a tool-call preamble, not the answer: drop it. */
    onContentReset?: () => void
    onStopReason?: (reason: string) => void
    onActivity?: (event: ActivityEvent) => void
    onAwaitingInput?: (payload: AwaitingInput) => void
    /** The durable run generating the answer, for a reply. */
    onRun?: (runId: string) => void
}

export interface TestRunRequest {
    agentId: string
    /** The vendor and model the agent's "Platform default" steps run on. */
    aiConfig: { aiVendor: string; model: string }
    prompt: string
    /** Sent with the request, so Stop can cancel the run from the first moment. */
    generationId: string
}

/** A failed step's or branch's error in the panel's wording of its code. */
function translatedActivity(event: ActivityEvent): ActivityEvent {
    if (event.type !== 'step.end' && event.type !== 'step.branch') return event
    const { error_code: code, error_params: params, error_detail: detail } = event as {
        error_code?: string
        error_params?: Record<string, string>
        error_detail?: string
    }
    if (!code) return event
    const error = (event as { error?: string }).error
    return { ...event, error: serverMessageText({ error, code, params, detail }, error ?? '') }
}

function streamError(frame: { v?: unknown; m?: unknown; c?: string; p?: Record<string, string>; d?: string }): StreamGenerationError {
    const error = typeof frame.v === 'string' ? frame.v : typeof frame.m === 'string' ? frame.m : undefined
    return new StreamGenerationError(serverMessageText({ error, code: frame.c, params: frame.p, detail: frame.d }, 'The run failed.'))
}

/** Reads the proxy's NDJSON chat stream and hands each frame to [cb]; rejects on an error frame or a cut stream. */
async function readStream(response: Response, cb: TestRunCallbacks): Promise<void> {
    const reader = response.body?.getReader()
    if (!reader) throw new StreamGenerationError('The run could not be read.')
    const decoder = new TextDecoder('utf-8')
    let buffer = ''
    let done = false

    const frame = (line: string) => {
        const trimmed = line.trim()
        if (!trimmed) return
        let msg: Record<string, unknown>
        try {
            msg = JSON.parse(trimmed)
        } catch {
            const failed = trimmed.match(/^\[Error: ([\s\S]*)\]$/)
            if (failed) throw new StreamGenerationError(failed[1] || 'The run failed.')
            cb.onDelta(line)
            return
        }
        switch (msg.t) {
            case 'run':
                if (typeof msg.v === 'string' && msg.v) cb.onRun?.(msg.v)
                break
            case 'c':
                if (typeof msg.v === 'string') cb.onDelta(msg.v)
                break
            case 'cr':
                cb.onContentReset?.()
                break
            case 'sr':
                if (typeof msg.v === 'string' && msg.v) cb.onStopReason?.(msg.v)
                break
            case 'ac':
                if (isActivityEvent(msg.v)) cb.onActivity?.(translatedActivity(msg.v))
                break
            case 'ai':
                if (msg.v && typeof msg.v === 'object') cb.onAwaitingInput?.(msg.v as AwaitingInput)
                break
            case 'err':
                throw streamError(msg)
            case 'done':
                done = true
                if (msg.status === 'cancelled') cb.onStopReason?.(STOP_REASON_CANCELLED)
                if (msg.status === 'error') throw streamError(msg)
                break
        }
    }

    try {
        for (;;) {
            const { done: ended, value } = await reader.read()
            if (ended) break
            buffer += decoder.decode(value, { stream: true })
            const lines = buffer.split('\n')
            buffer = lines.pop() ?? ''
            lines.forEach(frame)
        }
        if (buffer) frame(buffer)
        if (!done) throw new StreamGenerationError('The connection to the server was lost before the run finished.')
    } finally {
        reader.releaseLock()
    }
}

/**
 * A Try it run: the agent's answer to [request.prompt], streamed through the chat's stream
 * endpoint as a test run, so no conversation is saved and nothing is learned. It runs the
 * admin's draft of the agent (the published version when there is none) on the admin's own
 * account, and the proxy keeps it with the agent until it is deleted.
 */
export async function runTestStream(request: TestRunRequest, cb: TestRunCallbacks, signal?: AbortSignal): Promise<void> {
    const response = await apiStream(endpoints.generateTextStream, {
        aiConfig: request.aiConfig,
        prompt: { instructionId: '', instructionVersion: '', prompt: request.prompt },
        selectedResponseId: '',
        conversationId: '',
        client: 'ADMIN_PANEL',
        agentId: request.agentId,
        testRun: true,
        generationId: request.generationId,
    }, signal)
    await readStream(response, cb)
}

/** Stops a run: aborting the stream alone would leave the model running on the account's keys. */
export async function cancelGeneration(generationId: string): Promise<void> {
    await apiFetch(endpoints.cancelGeneration(generationId), { method: 'POST' })
}

/** Hands a paused run the admin's answer; true when the run took it. */
export async function resumeRun(runId: string, answer: unknown): Promise<boolean> {
    try {
        const body = await apiFetch<{ resumed?: boolean } | undefined>(endpoints.resumeRun(runId), { method: 'POST', body: answer })
        return body?.resumed !== false
    } catch {
        return false
    }
}
