import { useCallback, useEffect, useRef, useState } from 'react'
import { appendActivity } from '@genflowly/component-library'
import type { ActivityEvent, RunAnswer, TryItRun } from '@genflowly/component-library'
import { AIConfig } from '../../../context/AIContext'
import {
    AwaitingInput,
    STOP_REASON_CANCELLED,
    generateTextStream,
} from '../../../services/generateTextStreamService'
import { cancelGeneration } from '../../../services/cancelGenerationService'
import { resumeRun } from '../../../services/resumeRunService'
import { SavedTestRun, deleteAllTestRuns, deleteTestRun, getTestRun, listTestRuns } from '../../../services/agentTestRunsService'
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
    /** The run as kept with the agent; absent while it runs. */
    saved?: SavedTestRun
    /** Its activity log and answer are here (a kept run loads them when shown). */
    loaded?: boolean
}

/** A kept run, numbered [number] among the agent's runs; its log loads when it's shown. */
function fromSaved(saved: SavedTestRun, number: number): AgentTestRun {
    return {
        id: saved.id,
        number,
        status: saved.status,
        startedAt: Date.parse(saved.startedAt),
        durationMs: saved.durationMs ?? null,
        events: [],
        sources: [],
        answer: '',
        generationId: '',
        question: saved.question,
        saved,
        loaded: false,
    }
}

/** Kept runs, newest first, numbered from the oldest. */
const numbered = (saved: SavedTestRun[]): AgentTestRun[] => saved.map((run, i) => fromSaved(run, saved.length - i))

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
 * The agent editor's test runs. A run streams the agent's answer (your draft,
 * else the committed version) through the chat's stream client with
 * `testRun`, so the server saves no conversation and learns nothing; it keeps
 * the run with the agent until you delete it. Stop cancels it like the chat's
 * Stop; a run paused for input resumes with the person's reply. Kept runs
 * load with the agent, and a kept run's log loads when it's shown.
 */
export function useAgentTestRuns(
    agentId: string | null,
    aiConfig: AIConfig | undefined,
    getToken: () => Promise<string>,
) {
    const [prompt, setPrompt] = useState('')
    const [runs, setRuns] = useState<AgentTestRun[]>([])
    const [shownRunId, setShownRunId] = useState<string | null>(null)
    const runsRef = useRef(runs)
    runsRef.current = runs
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

    // Runs belong to one agent: its kept runs load with it.
    useEffect(() => {
        cancelAll()
        setRuns([])
        setShownRunId(null)
        if (!agentId) return
        let cancelled = false
        getTokenRef.current()
            .then(token => listTestRuns(token, agentId))
            .then(saved => {
                if (!cancelled) setRuns(list => [...numbered(saved), ...list.filter(r => !r.saved)])
            })
            .catch(e => console.warn('The kept test runs could not be loaded', e))
        return () => { cancelled = true }
    }, [agentId, cancelAll])

    /** A finished run becomes the one the server kept, with what streamed. */
    const adopt = useCallback(async (localId: string) => {
        if (!agentId) return
        try {
            const saved = await listTestRuns(await getTokenRef.current(), agentId)
            const live = runsRef.current.find(r => r.id === localId)
            if (!live) return
            const known = new Set(runsRef.current.flatMap(r => (r.saved ? [r.saved.id] : [])))
            const fresh = saved.find(s => !known.has(s.id) && (!live.runId || s.id.endsWith(`#${live.runId}`)))
            if (!fresh) return
            setRuns(list => list.map(r => (r.id === localId
                ? { ...r, id: fresh.id, saved: fresh, status: fresh.status, durationMs: fresh.durationMs ?? r.durationMs, loaded: true }
                : r)))
            setShownRunId(current => (current === localId ? fresh.id : current))
        } catch (e) {
            console.warn('The finished test run could not be matched to the kept one', e)
        }
    }, [agentId])

    const loading = useRef(new Map<string, Promise<void>>())

    /** Loads a kept run's activity log and answer, once. */
    const load = useCallback((id: string): Promise<void> => {
        const run = runsRef.current.find(r => r.id === id)
        if (!agentId || !run?.saved || run.loaded) return Promise.resolve()
        const pending = loading.current.get(id)
        if (pending) return pending
        const savedId = run.saved.id
        const request = (async () => {
            const detail = await getTestRun(await getTokenRef.current(), agentId, savedId)
            patch(id, () => ({
                events: detail.activity.reduce<ActivityEvent[]>((events, event) => appendActivity(events, event as ActivityEvent), []),
                answer: detail.response,
                error: detail.error ?? undefined,
                stopReason: detail.stopReason ?? null,
                loaded: true,
            }))
        })().finally(() => loading.current.delete(id))
        loading.current.set(id, request)
        return request
    }, [agentId, patch])

    const showRun = useCallback((id: string | null) => {
        setShownRunId(id)
        if (id) load(id).catch(e => patch(id, () => ({ error: e instanceof Error ? e.message : String(e) })))
    }, [load, patch])

    /** Loads both runs' logs, for a comparison. */
    const loadRuns = useCallback((ids: string[]) => Promise.all(ids.map(load)), [load])

    const deleteRun = useCallback(async (id: string) => {
        const run = runsRef.current.find(r => r.id === id)
        if (agentId && run?.saved) await deleteTestRun(await getTokenRef.current(), agentId, run.saved.id)
        setRuns(list => list.filter(r => r.id !== id))
        setShownRunId(current => (current === id ? null : current))
    }, [agentId])

    const deleteAll = useCallback(async () => {
        if (!agentId) return
        await deleteAllTestRuns(await getTokenRef.current(), agentId)
        setRuns(list => list.filter(r => r.status === 'running'))
        setShownRunId(current => (runsRef.current.some(r => r.id === current && r.status === 'running') ? current : null))
    }, [agentId])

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
                number: list.reduce((max, r) => Math.max(max, r.number), 0) + 1,
                status: 'running',
                startedAt: Date.now(),
                durationMs: null,
                events: [],
                sources: [],
                answer: '',
                generationId,
                question: text,
                loaded: true,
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
        await adopt(id)
    }, [agentId, aiConfig, prompt, getToken, patch, adopt])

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

    // The shown run's answer: a decision or a typed reply. Its request clears
    // once delivered, unless the stream has already brought the next one.
    const answer = useCallback(async (value: RunAnswer) => {
        const waiting = runs.find(r => r.id === shownRunId && r.awaiting)
        const runId = waiting?.runId
        if (!waiting || !runId) return false
        const ok = await resumeRun(await getToken(), runId, '', value)
        if (!ok) {
            if (ok === false) patch(waiting.id, () => ({ error: i18n.t('agentsPage.graphEditorPage.tryIt.replyFailed') }))
            return false
        }
        patch(waiting.id, r => r.awaiting?.request_id === waiting.awaiting?.request_id
            ? { awaiting: null, error: undefined }
            : {})
        return true
    }, [runs, shownRunId, getToken, patch])

    return { prompt, setPrompt, runs, shownRunId, showRun, run, stop, answer, deleteRun, deleteAll, loadRuns }
}
