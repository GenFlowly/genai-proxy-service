import { useCallback, useEffect, useRef, useState } from 'react'
import { discardDraft, saveDraft, VersionedType } from '../services/versioningService'

export type DraftStatus = 'saving' | 'saved' | 'failed' | null

/** How long after the last edit a draft is saved. */
export const DRAFT_SAVE_DELAY_MS = 1000

interface Options<T> {
    type: VersionedType
    /** Null for an item that doesn't exist yet: nothing is saved. */
    id: string | null
    getToken: () => Promise<string>
    /** True when [snapshot] is the published item: no draft is kept. */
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
 * Saves a person's draft of a versioned item a moment after they stop
 * editing, one save at a time, the newest last. A snapshot that matches the
 * published item drops the draft instead.
 */
export function useDraftAutosave<T>({ type, id, getToken, matchesPublished, delayMs = DRAFT_SAVE_DELAY_MS }: Options<T>) {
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
    const failure = useRef<Error | null>(null)
    const latest = useRef({ type, id, getToken, matchesPublished })
    latest.current = { type, id, getToken, matchesPublished }

    const run = useCallback(async () => {
        while (pending.current) {
            const { snapshot } = pending.current
            pending.current = null
            const { type: kind, id: itemId, getToken: token, matchesPublished: same } = latest.current
            if (!itemId) return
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
                    await discardDraft(await token(), kind, itemId, rev.current)
                    rev.current = null
                    setHasDraft(false)
                } else {
                    const saved = await saveDraft(await token(), kind, itemId, {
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
                // The error itself, so whoever flushes gets its class, code and status, not just its text
                failure.current = e instanceof Error ? e : new Error(String(e))
                setStatus('failed')
                setError(failure.current.message)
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
        if (failure.current) throw failure.current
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
