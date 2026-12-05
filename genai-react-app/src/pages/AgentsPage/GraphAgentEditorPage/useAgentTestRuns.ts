import { useCallback, useEffect, useRef, useState } from 'react'
import { appendActivity } from '@genflowly/component-library'
import type { TryItRun } from '@genflowly/component-library'
import { AIConfig } from '../../../context/AIContext'
import {
    AwaitingInput,
    STOP_REASON_CANCELLED,
    generateTextStream,
} from '../../../services/generateTextStreamService'
import { cancelGeneration } from '../../../services/cancelGenerationService'
import { resumeRun } from '../../../services/resumeRunService'
import i18n from '../../../i18n'

/** A Try it run, with what the page needs to stop it, answer it and show its answer. */
export interface AgentTestRun extends TryItRun {
    /** The answer as it streams. */
    answer: string
    /** Sent with the request, so Stop can cancel the run from the first moment. */
    generationId: string
    /** The durable run's id, for a reply. */
    runId?: string
    /** The question the run waits on, while it waits. */
    awaiting?: AwaitingInput | null
}

// crypto.randomUUID requires a secure context — fall back for plain-HTTP dev hosts and jsdom
const newId = (): string =>
    globalThis.crypto?.randomUUID?.() ?? `run-${Date.now()}-${Math.random().toString(36).slice(2)}`

/** How a run that streamed to its end ended. */
function ended(run: AgentTestRun, stopReason: string | null): Partial<AgentTestRun> {
    const turnEnd = run.events.find(e => e.type === 'turn.end')
    const status = stopReason === STOP_REASON_CANCELLED
        ? 'stopped'
        : turnEnd?.type === 'turn.end' && turnEnd.outcome === 'error' ? 'failed' : 'done'
    const durationMs = turnEnd?.type === 'turn.end' && turnEnd.duration_ms != null
        ? turnEnd.duration_ms
        : Date.now() - run.startedAt
    // A reply that failed earlier is moot once the run has ended.
    return { status, durationMs, awaiting: null, error: undefined }
}

/**
 * The agent editor's test runs. A run streams the saved agent's answer to the
 * prompt through the chat's stream client with `testRun`, so the server saves
 * no conversation, learns nothing and counts no usage. Stop cancels it like
 * the chat's Stop; a run paused for input resumes with the person's reply.
 */
export function useAgentTestRuns(
    agentId: string | null,
    aiConfig: AIConfig | undefined,
    getToken: () => Promise<string>,
) {
    const [prompt, setPrompt] = useState('')
    const [runs, setRuns] = useState<AgentTestRun[]>([])
    const [shownRunId, setShownRunId] = useState<string | null>(null)
    const open = useRef(new Map<string, { controller: AbortController; generationId: string }>())
    const getTokenRef = useRef(getToken)
    getTokenRef.current = getToken

    const patch = useCallback(
        (id: string, change: (run: AgentTestRun) => Partial<AgentTestRun>) =>
            setRuns(list => list.map(run => (run.id === id ? { ...run, ...change(run) } : run))),
        [],
    )

    // Leaving a run (another agent, or the editor) cancels its generation:
    // aborting only the stream would leave it running on the customer's keys.
    const cancelAll = useCallback(() => {
        open.current.forEach(({ controller, generationId }) => {
            getTokenRef.current()
                .then(token => cancelGeneration(token, generationId))
                .catch(e => console.warn('Cancel of the test run failed', e))
            controller.abort()
        })
    }, [])

    // Runs belong to one agent.
    useEffect(() => {
        cancelAll()
        setRuns([])
        setShownRunId(null)
    }, [agentId, cancelAll])

    useEffect(() => cancelAll, [cancelAll])

    const run = useCallback(async () => {
        const text = prompt.trim()
        if (!agentId || !aiConfig || !text) return
        const id = newId()
        const generationId = newId()
        const controller = new AbortController()
        open.current.set(id, { controller, generationId })
        setRuns(list => [
            ...list,
            {
                id,
                number: list.length + 1,
                status: 'running',
                startedAt: Date.now(),
                durationMs: null,
                events: [],
                sources: [],
                answer: '',
                generationId,
            },
        ])
        setShownRunId(id)
        let stopReason: string | null = null
        try {
            const token = await getToken()
            await generateTextStream(
                token,
                {
                    aiConfig,
                    prompt: { instructionId: '', instructionVersion: '', prompt: text },
                    selectedResponseId: '',
                    conversationId: '',
                    client: 'REACT_APP',
                    agentId,
                    testRun: true,
                    generationId,
                },
                chunk => patch(id, r => ({ answer: r.answer + chunk })),
                undefined,
                event => patch(id, r => ({ events: appendActivity(r.events, event) })),
                controller.signal,
                sources => patch(id, () => ({ sources })),
                undefined,
                payload => patch(id, r => ({
                    awaiting: payload,
                    // A new question: a failed reply to the last one is moot.
                    error: undefined,
                    runId: typeof payload.run_id === 'string' ? payload.run_id : r.runId,
                })),
                () => patch(id, () => ({ answer: '' })),
                reason => {
                    stopReason = reason
                    patch(id, () => ({ stopReason: reason }))
                },
                { onRun: runId => patch(id, () => ({ runId })) },
            )
            patch(id, r => ended(r, stopReason))
        } catch (e) {
            patch(id, r => controller.signal.aborted
                ? { status: 'stopped', durationMs: Date.now() - r.startedAt, stopReason: STOP_REASON_CANCELLED, awaiting: null }
                : { status: 'failed', durationMs: Date.now() - r.startedAt, error: e instanceof Error ? e.message : String(e), awaiting: null })
        } finally {
            open.current.delete(id)
        }
    }, [agentId, aiConfig, prompt, getToken, patch])

    const stop = useCallback(async () => {
        const running = runs.find(r => r.status === 'running')
        if (!running) return
        try {
            await cancelGeneration(await getToken(), running.generationId)
        } catch (e) {
            console.warn('Cancel of the test run failed', e)
        }
        open.current.get(running.id)?.controller.abort()
    }, [runs, getToken])

    const reply = useCallback(async (text: string) => {
        const waiting = runs.find(r => r.id === shownRunId && r.awaiting)
        const runId = waiting?.runId
        if (!waiting || !runId) return
        patch(waiting.id, () => ({ awaiting: null, error: undefined }))
        const ok = await resumeRun(await getToken(), runId, '', { reply: text })
        if (!ok) patch(waiting.id, () => ({ awaiting: waiting.awaiting, error: i18n.t('agentsPage.graphEditorPage.tryIt.replyFailed') }))
    }, [runs, shownRunId, getToken, patch])

    return { prompt, setPrompt, runs, shownRunId, setShownRunId, run, stop, reply }
}
