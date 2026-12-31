import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAuth } from '../context/AuthContext'
import { DRAFT_SAVE_DELAY_MS, DraftStatus, useDraftAutosave } from './useDraftAutosave'
import { DraftState, VersionedType, VersioningError, getDraft, restoreVersion } from '../services/versioningService'
import { whenReachable } from '../stores/connectivityStore'
import { noticeSaid } from '../stores/hostRefusalStore'

/** How long after a lost `create` its item is looked for: the lists read an index that lags a write. */
export const LOOK_AFTER_MS = 3000

interface Options<T> {
    type: VersionedType
    /** Null for an item that doesn't exist yet: `create` makes it on the first save. */
    id: string | null
    /** The published item: the draft is counted against it. */
    published: T
    publishedVersion: number
    /** False for someone who can only read the item: no draft is opened or saved. @default true */
    enabled?: boolean
    /** An older version to put into the draft (asks first when there is one). */
    restoreFrom?: number | null
    /** Whether two snapshots are the same item. */
    same: (a: T, b: T) => boolean
    /** A commit was refused because the item changed since: reload it. */
    onStale?: () => void
    /**
     * Makes the item, holding this first draft, when there's no `id` yet; its
     * id. Later edits save as the item's draft.
     */
    create?: (snapshot: T) => Promise<string>
    /** The id of the item that a `create` of [snapshot] made without an answer, null when there's none. Goes with `create`. */
    findCreated?: (snapshot: T) => Promise<string | null>
    /** `create` made the item: its id, for the page's address. */
    onCreated?: (id: string) => void
    /** The item had no version, was left with nothing in it, and is gone. */
    onLeftEmpty?: (id: string) => void
    /** @default DRAFT_SAVE_DELAY_MS */
    delayMs?: number
}

function errorText(error: unknown): string | null {
    return error instanceof Error ? error.message : null
}

/**
 * Your draft of a versioned item: opens on it (or the published item), saves
 * every edit a moment later, and commits it with an optional message. A
 * draft from before the latest version says so, unless the versions since
 * were the server's own (`rebaseable`); an older version restored into it
 * asks first when you already have one. A new item is made on its first
 * save; when nobody knows whether that made it, it is looked for once, and
 * made again only when the person asks (`tryAgain`). Emptied, it stays as
 * long as the page is open, and goes when it is left that way.
 */
export function useVersionedDraft<T>({
    type, id: idProp, published, publishedVersion, enabled = true, restoreFrom, same, onStale, create, findCreated, onCreated, onLeftEmpty,
    delayMs = DRAFT_SAVE_DELAY_MS,
}: Options<T>) {
    const { t } = useTranslation()
    const { getAccessTokenSilently } = useAuth()
    const publishedRef = useRef(published)
    publishedRef.current = published
    const publishedVersionRef = useRef(publishedVersion)
    publishedVersionRef.current = publishedVersion

    // The id `create` gave the item; the page's address catches up after.
    const [createdId, setCreatedId] = useState<string | null>(null)
    const createdRef = useRef<string | null>(null)
    const id = idProp ?? createdId

    const [snapshot, setSnapshot] = useState<T | null>(null)
    const snapshotRef = useRef<T | null>(null)
    snapshotRef.current = snapshot
    const [draftBase, setDraftBase] = useState<number | null>(null)
    const [rebaseable, setRebaseable] = useState(false)
    const [replacing, setReplacing] = useState<{ version: number; rev: number } | null>(null)
    const [committing, setCommitting] = useState(false)
    const [error, setError] = useState<string | null>(null)
    // The last refused commit; a VersioningError carries the server's code and params.
    const [commitFailure, setCommitFailure] = useState<Error | null>(null)
    const [createStatus, setCreateStatus] = useState<DraftStatus>(null)

    // The published version the snapshot is, untouched; null once it's a draft or typed in.
    const following = useRef<number | null>(null)

    const autosave = useDraftAutosave<T>({
        type,
        id: enabled ? id : null,
        getToken: getAccessTokenSilently,
        matchesPublished: (draft, baseVersion) => publishedVersionRef.current > 0
            && baseVersion <= publishedVersionRef.current && same(draft, publishedRef.current),
        same,
        onCommitted: () => {
            setDraftBase(null)
            setRebaseable(false)
            onStale?.()
        },
        delayMs,
    })
    const { reset, settleCommit } = autosave

    const open = useCallback((state: DraftState<T>) => {
        const saved = state.draft && state.snapshot ? state.snapshot : null
        setSnapshot(saved ?? publishedRef.current)
        following.current = saved ? null : publishedVersionRef.current
        setDraftBase(saved && state.draft ? state.draft.baseVersion : null)
        setRebaseable(state.rebaseable === true)
        // The base is the version on screen, which can be older than the newest one.
        reset({ baseVersion: state.draft?.baseVersion ?? publishedVersionRef.current, rev: state.draft?.rev ?? null, snapshot: saved ?? undefined })
    }, [reset])

    const restore = useCallback(async (version: number, rev: number | null) => {
        if (!id) return
        open(await restoreVersion<T>(await getAccessTokenSilently(), type, id, { version, rev }))
    }, [getAccessTokenSilently, type, id, open])

    const restoring = restoreFrom != null && restoreFrom !== publishedVersion ? restoreFrom : null
    useEffect(() => {
        // The item this hook just made is open already, with what was typed since.
        if (id && id === createdRef.current) return
        let cancelled = false
        if (!enabled || !id) {
            open({ publishedVersion, draft: null })
            return
        }
        const load = async () => {
            try {
                const state = await getDraft<T>(await getAccessTokenSilently(), type, id)
                if (cancelled) return
                if (restoring == null) open(state)
                else if (state.draft) {
                    open(state)
                    setReplacing({ version: restoring, rev: state.draft.rev })
                } else await restore(restoring, null)
            } catch (e) {
                if (cancelled) return
                setError(errorText(e))
                open({ publishedVersion, draft: null })
            }
        }
        load()
        return () => { cancelled = true }
        // eslint-disable-next-line react-hooks/exhaustive-deps -- once per item and starting point
    }, [type, id, restoring, enabled])

    // A newer version came while nothing was drafted here (the server's own, when a part it holds was committed or deleted).
    useEffect(() => {
        if (following.current == null || publishedVersion <= following.current) return
        following.current = publishedVersion
        setSnapshot(published)
        snapshotRef.current = published
        reset({ baseVersion: publishedVersion, rev: null })
    }, [published, publishedVersion, reset])

    useEffect(() => { settleCommit() }, [publishedVersion, settleCommit])

    const createTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
    const creating = useRef(false)
    // What was sent to be made; without an id, nobody knows whether it was.
    const begun = useRef<{ sent: T; id: string | null; looked: boolean } | null>(null)
    const left = useRef(false)
    const latest = useRef({ create, findCreated, onCreated, same })
    latest.current = { create, findCreated, onCreated, same }
    useEffect(() => {
        left.current = false
        return () => {
            left.current = true
            if (createTimer.current) clearTimeout(createTimer.current)
        }
    }, [])

    const runCreate = useCallback(async (asked = false) => {
        createTimer.current = null
        const first = snapshotRef.current
        const { create: make, findCreated: find, same: equal } = latest.current
        if (!first || !make || creating.current || createdRef.current) return
        if (begun.current?.looked && !begun.current.id && !asked) return
        creating.current = true
        setCreateStatus('saving')
        try {
            if (begun.current && !begun.current.id) {
                begun.current.id = await find?.(begun.current.sent) ?? null
                if (!begun.current.id && !asked) {
                    begun.current.looked = true
                    setCreateStatus('failed')
                    return
                }
            }
            if (!begun.current?.id && equal(snapshotRef.current ?? first, publishedRef.current)) {
                // Emptied before it was made: there is nothing to make.
                begun.current = null
                setCreateStatus(null)
                setError(null)
                return
            }
            if (!begun.current?.id) {
                const attempt = { sent: first, id: null as string | null, looked: false }
                begun.current = attempt
                try {
                    attempt.id = await make(first)
                } catch (e) {
                    if (!noticeSaid(e)) begun.current = null
                    else void whenReachable().then(() => {
                        if (!left.current && !createTimer.current) createTimer.current = setTimeout(runCreate, LOOK_AFTER_MS)
                    })
                    throw e
                }
            }
            const { id: newId, sent } = begun.current as { id: string; sent: T }
            const state = await getDraft<T>(await getAccessTokenSilently(), type, newId)
            createdRef.current = newId
            reset({
                baseVersion: state.draft?.baseVersion ?? state.publishedVersion,
                rev: state.draft?.rev ?? null,
                snapshot: state.snapshot ?? sent,
            })
            setDraftBase(state.draft?.baseVersion ?? null)
            setCreatedId(newId)
            setCreateStatus('saved')
            setError(null)
            latest.current.onCreated?.(newId)
            const now = snapshotRef.current
            if (now && JSON.stringify(now) !== JSON.stringify(state.snapshot ?? sent)) autosave.schedule(now)
        } catch (e) {
            setCreateStatus('failed')
            setError(begun.current ? t('versionDraft.notSaved') : errorText(e))
        } finally {
            creating.current = false
        }
    }, [autosave, getAccessTokenSilently, reset, t, type])

    const leaving = useRef<() => void>(() => { })
    leaving.current = () => {
        if (!id || !snapshot || publishedVersion > 0 || !same(snapshot, published)) return
        autosave.discardEmpty(published).then(gone => { if (gone) onLeftEmpty?.(id) }).catch(() => undefined)
    }
    useEffect(() => () => leaving.current(), [])

    const update = (next: T) => {
        if (!enabled) return
        following.current = null
        setSnapshot(next)
        snapshotRef.current = next
        if (id) {
            autosave.schedule(next)
            return
        }
        if (!create || same(next, publishedRef.current)) return
        if (createTimer.current) clearTimeout(createTimer.current)
        createTimer.current = setTimeout(runCreate, delayMs)
    }

    /** Makes the item now, after another look for it. */
    const tryAgain = () => {
        if (createTimer.current) clearTimeout(createTimer.current)
        void runCreate(true)
    }

    /** Commits the draft as it is now; the new version's number, or null (the error says why). */
    const commit = async (message: string): Promise<number | null> => {
        if (!snapshot || !id || !enabled) return null
        setCommitting(true)
        setError(null)
        setCommitFailure(null)
        try {
            autosave.schedule(snapshot)
            const version = await autosave.commit(message.trim())
            if (version == null) throw new Error(t('versionDraft.nothingToCommit', { version: publishedVersion }))
            following.current = version
            setDraftBase(null)
            setRebaseable(false)
            return version
        } catch (e) {
            setError(errorText(e) ?? t('versionDraft.commitFailed'))
            setCommitFailure(e instanceof Error ? e : new Error(t('versionDraft.commitFailed')))
            if (e instanceof VersioningError && e.status === 409) onStale?.()
            return null
        } finally {
            setCommitting(false)
        }
    }

    /**
     * Discards the draft; null when that failed (the error says why). `savedElsewhere`: what was typed here is gone, and
     * the draft that was saved somewhere else since is open now, not discarded.
     */
    const discard = async (): Promise<'discarded' | 'savedElsewhere' | null> => {
        if (!id) return null
        setError(null)
        try {
            const state = await autosave.discard()
            open(state)
            if (state.publishedVersion > publishedVersionRef.current) onStale?.()
            return state.draft ? 'savedElsewhere' : 'discarded'
        } catch (e) {
            setError(errorText(e) ?? t('instructionsPage.sheet.discardFailed'))
            return null
        }
    }

    const replaceDraft = async () => {
        if (!replacing) return
        try {
            await restore(replacing.version, replacing.rev)
        } catch (e) {
            setError(errorText(e))
        }
        setReplacing(null)
    }

    const changed = !!snapshot && !same(snapshot, published)
    // Behind only by versions the server made on its own: the commit goes on top of the current one.
    const stale = draftBase != null && draftBase < publishedVersion && !rebaseable
    const shownError = error
        ?? (autosave.status === 'failed' ? autosave.error : null)
        ?? (stale ? t('serverMessages.VERSION_CHANGED_SINCE_DRAFT', { base: draftBase, current: publishedVersion }) : null)

    return {
        /** The item's id: the one it opened with, or the one its first save made. */
        id,
        snapshot,
        update,
        changed,
        draftBase,
        rebaseable,
        stale,
        publishedVersion,
        error: shownError,
        status: autosave.status ?? createStatus,
        hasDraft: autosave.hasDraft,
        /** There is a draft, or an edit that couldn't be saved. */
        canDiscard: autosave.hasDraft || autosave.status === 'failed',
        /** The item isn't made: makes it when the person asks. */
        tryAgain: !id && createStatus === 'failed' ? tryAgain : null,
        replacing,
        replaceDraft,
        keepDraft: () => setReplacing(null),
        committing,
        commit,
        commitFailure,
        discard,
    }
}

export type VersionedDraft<T> = ReturnType<typeof useVersionedDraft<T>>
