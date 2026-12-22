import { useCallback, useEffect, useRef, useState } from 'react'
import { AgentRef, discardDraft, saveDraft } from '../services/agentVersionsService'
import { errorToastText } from '../shell/ToastContext'

export type DraftStatus = 'saving' | 'saved' | 'failed' | null

/** How long after the last edit a draft is saved. */
export const DRAFT_SAVE_DELAY_MS = 1000

interface Options<T> {
    /** The agent; null while none is open: nothing is saved. */
    agent: AgentRef | null
    /** True when [snapshot] is the published agent: no draft is kept. */
    matchesPublished: (snapshot: T) => boolean
    delayMs?: number
}

/** The draft the server holds when the editor opens, or after a commit or a restore. */
export interface DraftBase {
    /** The version the draft started from (the published one when there's no draft). */
    baseVersion: number
    rev: number | null
    /** What the server holds, so the same snapshot isn't saved again. */
    snapshot?: unknown
}

/**
 * Saves the admin's draft of an agent a moment after they stop editing, one
 * save at a time, the newest last, as the web app saves a person's draft. A
 * snapshot that matches the published agent drops the draft instead.
 */
export function useDraftAutosave<T>({ agent, matchesPublished, delayMs = DRAFT_SAVE_DELAY_MS }: Options<T>) {
    const [status, setStatus] = useState<DraftStatus>(null)
    const [error, setError] = useState<string | null>(null)
    const [hasDraft, setHasDraft] = useState(false)
    const rev = useRef<number | null>(null)
    const baseVersion = useRef(0)
    const lastSaved = useRef<string | null>(null)
    const pending = useRef<{ snapshot: T } | null>(null)
    const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
    const running = useRef<Promise<void>>(Promise.resolve())
    const inFlight = useRef(false)
    const failure = useRef<string | null>(null)
    const latest = useRef({ agent, matchesPublished })
    latest.current = { agent, matchesPublished }

    const run = useCallback(async () => {
        while (pending.current) {
            const { snapshot } = pending.current
            pending.current = null
            const { agent: item, matchesPublished: same } = latest.current
            if (!item) return
            const text = JSON.stringify(snapshot)
            if (text === lastSaved.current) continue
            if (same(snapshot) && rev.current == null) {
                // Nothing to keep and no draft to drop.
                lastSaved.current = text
                setStatus(null)
                continue
            }
            setStatus('saving')
            inFlight.current = true
            try {
                if (same(snapshot)) {
                    await discardDraft(item, rev.current)
                    rev.current = null
                    setHasDraft(false)
                } else {
                    const saved = await saveDraft(item, {
                        baseVersion: baseVersion.current, rev: rev.current, snapshot,
                    })
                    rev.current = saved.draft?.rev ?? null
                    setHasDraft(rev.current != null)
                }
                lastSaved.current = text
                failure.current = null
                setStatus(rev.current != null ? 'saved' : null)
                setError(null)
            } catch (e) {
                pending.current = null
                failure.current = errorToastText(e, 'Saving the draft failed')
                setStatus('failed')
                setError(failure.current)
                return
            } finally {
                inFlight.current = false
            }
        }
    }, [])

    const start = useCallback(() => {
        timer.current = null
        running.current = running.current.then(run)
    }, [run])

    /** Saves [snapshot] once edits pause. */
    const schedule = useCallback((snapshot: T) => {
        pending.current = { snapshot }
        if (timer.current) clearTimeout(timer.current)
        timer.current = setTimeout(start, delayMs)
    }, [delayMs, start])

    /**
     * Saves what's waiting now; resolves once nothing is waiting or saving,
     * with the draft's rev (null: no draft), and rejects when the save failed.
     */
    const flush = useCallback(async (): Promise<number | null> => {
        if (timer.current) {
            clearTimeout(timer.current)
            start()
        }
        await running.current
        if (failure.current) throw new Error(failure.current)
        return rev.current
    }, [start])

    /** The draft the server holds now (on open, after a commit or a restore). */
    const reset = useCallback((base: DraftBase) => {
        if (timer.current) clearTimeout(timer.current)
        timer.current = null
        pending.current = null
        rev.current = base.rev
        baseVersion.current = base.baseVersion
        lastSaved.current = base.snapshot === undefined ? null : JSON.stringify(base.snapshot)
        failure.current = null
        setHasDraft(base.rev != null)
        setStatus(null)
        setError(null)
    }, [])

    /** True while an edit hasn't reached the server. */
    const unsaved = useCallback(() => timer.current != null || pending.current != null || inFlight.current, [])

    // Leaving saves the edit still waiting rather than dropping it.
    useEffect(() => () => {
        if (!timer.current) return
        clearTimeout(timer.current)
        start()
    }, [start])

    return { status, error, hasDraft, schedule, flush, reset, unsaved, rev }
}
