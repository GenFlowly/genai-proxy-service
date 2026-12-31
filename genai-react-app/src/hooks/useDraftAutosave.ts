import { useCallback, useEffect, useRef, useState } from 'react'
import {
    commitDraft, discardDraft, DraftState, getDraft, isDraftChanged, saveDraft, VersionedType, VersioningError,
} from '../services/versioningService'
import { noticeSaid } from '../stores/hostRefusalStore'

export type DraftStatus = 'saving' | 'saved' | 'failed' | null

/** How long after the last edit a draft is saved. */
export const DRAFT_SAVE_DELAY_MS = 1000

interface Options<T> {
    type: VersionedType
    /** Null for an item that doesn't exist yet: nothing is saved. */
    id: string | null
    getToken: () => Promise<string>
    /**
     * True when [snapshot] is the published item, and the draft started from it or an older one: no draft is kept.
     * Never for an item without a version, which is its draft alone: it would go too.
     */
    matchesPublished: (snapshot: T, baseVersion: number) => boolean
    /** Whether two snapshots are the same item; the server's copy can differ in its form. */
    same: (a: T, b: T) => boolean
    /** The draft turned out to be committed as [version], by a commit whose answer never came. */
    onCommitted?: (version: number) => void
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

const itemOf = (type: VersionedType, id: string) => `${type}:${id}`
/** On how many pages of this tab an item is open. */
const openPages = new Map<string, number>()

/**
 * Saves a person's draft of a versioned item a moment after they stop
 * editing, one save at a time, the newest last. A snapshot that matches the
 * published item drops the draft instead.
 *
 * Every save names the revision it replaces. After one whose answer never
 * came the page names an old one, so a refusal for the revision reads the
 * draft: when it is what this page sent, the next save goes on from it. A
 * draft that holds anything else was changed somewhere else, and stays.
 */
export function useDraftAutosave<T>({
    type, id, getToken, matchesPublished, same, onCommitted, delayMs = DRAFT_SAVE_DELAY_MS,
}: Options<T>) {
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
    // What was sent since the server last answered: any of it may be what it holds.
    const unanswered = useRef<T[]>([])
    // The removal or commit nobody knows the end of: either may have taken the draft away.
    const removal = useRef<'discard' | 'commit' | null>(null)
    const latest = useRef({ type, id, getToken, matchesPublished, same, onCommitted })
    latest.current = { type, id, getToken, matchesPublished, same, onCommitted }

    useEffect(() => {
        if (!id) return undefined
        const item = itemOf(type, id)
        openPages.set(item, (openPages.get(item) ?? 0) + 1)
        return () => {
            const others = (openPages.get(item) ?? 1) - 1
            if (others > 0) openPages.set(item, others)
            else openPages.delete(item)
        }
    }, [type, id])

    const answered = useCallback(() => {
        unanswered.current = []
        removal.current = null
    }, [])

    /** Goes on from the draft this page's own unanswered call left; false when it isn't that, or can't be read. */
    const takeOwn = useCallback(async (kind: VersionedType, itemId: string): Promise<boolean> => {
        let state: DraftState<T>
        try {
            state = await getDraft<T>(await latest.current.getToken(), kind, itemId)
        } catch {
            return false
        }
        const held = state.draft && state.snapshot ? state.snapshot : null
        const own = held && unanswered.current.find(sent => latest.current.same(sent, held))
        const removed = state.draft ? null : removal.current
        answered()
        if (!own && !removed) return false
        rev.current = state.draft?.rev ?? null
        lastSaved.current = own ? JSON.stringify(own) : null
        if (removed === 'commit') {
            baseVersion.current = state.publishedVersion
            latest.current.onCommitted?.(state.publishedVersion)
        }
        failure.current = null
        setHasDraft(rev.current != null)
        setStatus(rev.current != null ? 'saved' : null)
        setError(null)
        return true
    }, [answered])

    /** [send], which takes the draft away; noted as long as its answer is missing. */
    const removing = useCallback(async <R,>(kind: 'discard' | 'commit', send: () => Promise<R>): Promise<R> => {
        const before = removal.current
        removal.current = kind
        try {
            return await send()
        } catch (e) {
            if (!noticeSaid(e)) removal.current = before
            throw e
        }
    }, [])

    const run = useCallback(async () => {
        while (pending.current) {
            const { snapshot } = pending.current
            pending.current = null
            const { type: kind, id: itemId, getToken: token, matchesPublished: published } = latest.current
            if (!itemId) return
            const text = JSON.stringify(snapshot)
            if (text === lastSaved.current) continue
            const matches = published(snapshot, baseVersion.current)
            const at = rev.current
            if (matches && at == null && unanswered.current.length === 0) {
                // Nothing to keep and no draft to drop.
                lastSaved.current = text
                setStatus(null)
                continue
            }
            setStatus('saving')
            inFlight.current = true
            try {
                if (matches && at == null) {
                    // A save whose answer never came may have left a draft, which goes too.
                    if (await takeOwn(kind, itemId)) {
                        pending.current ??= { snapshot }
                        continue
                    }
                    if (unanswered.current.length > 0) throw failure.current
                } else if (matches && at != null) {
                    const auth = await token()
                    await removing('discard', () => discardDraft(auth, kind, itemId, at))
                    rev.current = null
                    setHasDraft(false)
                } else {
                    const auth = await token()
                    unanswered.current.push(snapshot)
                    const saved = await saveDraft(auth, kind, itemId, {
                        baseVersion: baseVersion.current, rev: rev.current, snapshot,
                    })
                    rev.current = saved.draft?.rev ?? null
                    setHasDraft(rev.current != null)
                }
                answered()
                lastSaved.current = text
                failure.current = null
                setStatus(rev.current != null ? 'saved' : null)
                setError(null)
            } catch (e) {
                if (isDraftChanged(e) && await takeOwn(kind, itemId)) {
                    pending.current ??= { snapshot }
                    continue
                }
                // What the server holds now isn't known, so the last saved text is sent too when it comes back.
                lastSaved.current = null
                // The error itself, so whoever flushes gets its class, code and status, not just its text
                failure.current = e instanceof Error ? e : new Error(String(e))
                setStatus('failed')
                setError(failure.current.message)
                return
            } finally {
                inFlight.current = false
            }
        }
    }, [answered, removing, takeOwn])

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
        answered()
        setHasDraft(base.rev != null)
        setStatus(null)
        setError(null)
    }, [answered])

    /**
     * Makes the draft, with what's waiting, the next version: its number, or null when there's no draft. The draft may
     * be that version already, by a commit whose answer never came.
     */
    const commit = useCallback(async (message: string): Promise<number | null> => {
        await flush()
        const { type: kind, id: itemId, getToken: token } = latest.current
        if (!itemId) return null
        if (removal.current === 'commit' && await takeOwn(kind, itemId)) return baseVersion.current
        const at = rev.current
        if (at == null) return null
        const auth = await token()
        const { version } = await removing('commit', () => commitDraft(auth, kind, itemId, { rev: at, ...(message ? { message } : {}) }))
        reset({ baseVersion: version, rev: null })
        return version
    }, [flush, removing, reset, takeOwn])

    /**
     * Removes the draft, and with it what's waiting to be saved; `reset` opens what is there then. A draft saved
     * somewhere else since isn't removed, as nobody here has seen it: it is in the answer.
     */
    const discard = useCallback(async (): Promise<DraftState<T>> => {
        const { type: kind, id: itemId, getToken: token } = latest.current
        if (!itemId) throw new Error('No item to discard the draft of')
        if (timer.current) clearTimeout(timer.current)
        timer.current = null
        const waiting = pending.current
        pending.current = null
        await running.current
        const remove = async (at: number) => {
            const auth = await token()
            return await removing('discard', () => discardDraft(auth, kind, itemId, at)) as DraftState<T>
        }
        try {
            if (rev.current != null) {
                try {
                    return await remove(rev.current)
                } catch (e) {
                    if (!isDraftChanged(e)) throw e
                }
            }
            const state = await getDraft<T>(await token(), kind, itemId)
            const held = state.draft && state.snapshot ? state.snapshot : null
            const own = held && unanswered.current.some(sent => latest.current.same(sent, held))
            return state.draft && own ? await remove(state.draft.rev) : state
        } catch (e) {
            // An item without a version is gone with its draft.
            if (baseVersion.current === 0 && e instanceof VersioningError && e.status === 404) return { publishedVersion: 0, draft: null }
            if (waiting) schedule(waiting.snapshot)
            throw e
        }
    }, [removing, schedule])

    /**
     * Removes the draft of an item without a version, once this page is left, when it holds [empty] and is the one this
     * page saved last; whether it did. The revision alone doesn't say so: the draft that follows a commit counts from 1
     * again. A page of this tab that has the item open again keeps it, and removes it when it is left empty itself.
     */
    const discardEmpty = useCallback(async (empty: T): Promise<boolean> => {
        const at = await flush()
        const { type: kind, id: itemId, getToken: token, same: equal } = latest.current
        if (!itemId || at == null) return false
        const auth = await token()
        const { publishedVersion, snapshot } = await getDraft<T>(auth, kind, itemId)
        if (publishedVersion > 0 || !snapshot || !equal(snapshot, empty)) return false
        if (openPages.has(itemOf(kind, itemId))) return false
        await removing('discard', () => discardDraft(auth, kind, itemId, at))
        return true
    }, [flush, removing])

    /** The item has a newer version: whether a commit whose answer never came made it. */
    const settleCommit = useCallback(() => {
        if (removal.current !== 'commit') return
        running.current = running.current.then(async () => {
            const { type: kind, id: itemId } = latest.current
            if (removal.current === 'commit' && itemId) await takeOwn(kind, itemId)
        })
    }, [takeOwn])

    /** True while an edit hasn't reached the server. */
    const unsaved = useCallback(() => timer.current != null || pending.current != null || inFlight.current, [])

    // Leaving saves the edit still waiting rather than dropping it.
    useEffect(() => () => {
        if (!timer.current) return
        clearTimeout(timer.current)
        start()
    }, [start])

    return { status, error, hasDraft, schedule, flush, reset, commit, discard, discardEmpty, settleCommit, unsaved, rev }
}
