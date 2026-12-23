import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAuth } from '../context/AuthContext'
import { DRAFT_SAVE_DELAY_MS, DraftStatus, useDraftAutosave } from './useDraftAutosave'
import { DraftState, VersionedType, VersioningError, commitDraft, discardDraft, getDraft, restoreVersion } from '../services/versioningService'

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
    /** `create` made the item: its id, for the page's address. */
    onCreated?: (id: string) => void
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
 * save.
 */
export function useVersionedDraft<T>({
    type, id: idProp, published, publishedVersion, enabled = true, restoreFrom, same, onStale, create, onCreated, delayMs = DRAFT_SAVE_DELAY_MS,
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
        matchesPublished: draft => same(draft, publishedRef.current),
        delayMs,
    })
    const { reset } = autosave

    const open = useCallback((state: DraftState<T>) => {
        const saved = state.draft && state.snapshot ? state.snapshot : null
        setSnapshot(saved ?? publishedRef.current)
        following.current = saved ? null : publishedVersionRef.current
        setDraftBase(saved && state.draft ? state.draft.baseVersion : null)
        setRebaseable(state.rebaseable === true)
        reset({ baseVersion: state.draft?.baseVersion ?? state.publishedVersion, rev: state.draft?.rev ?? null, snapshot: saved ?? undefined })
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

    const createTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
    const creating = useRef(false)
    const latest = useRef({ create, onCreated, same })
    latest.current = { create, onCreated, same }
    useEffect(() => () => {
        if (createTimer.current) clearTimeout(createTimer.current)
    }, [])

    const runCreate = useCallback(async () => {
        createTimer.current = null
        const first = snapshotRef.current
        const make = latest.current.create
        if (!first || !make || creating.current || createdRef.current) return
        creating.current = true
        setCreateStatus('saving')
        try {
            const newId = await make(first)
            const state = await getDraft<T>(await getAccessTokenSilently(), type, newId)
            createdRef.current = newId
            reset({
                baseVersion: state.draft?.baseVersion ?? state.publishedVersion,
                rev: state.draft?.rev ?? null,
                snapshot: state.snapshot ?? first,
            })
            setDraftBase(state.draft?.baseVersion ?? null)
            setCreatedId(newId)
            setCreateStatus('saved')
            setError(null)
            latest.current.onCreated?.(newId)
            const now = snapshotRef.current
            if (now && JSON.stringify(now) !== JSON.stringify(state.snapshot ?? first)) autosave.schedule(now)
        } catch (e) {
            setCreateStatus('failed')
            setError(errorText(e))
        } finally {
            creating.current = false
        }
    }, [autosave, getAccessTokenSilently, reset, type])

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

    /** Commits the draft as it is now; the new version's number, or null (the error says why). */
    const commit = async (message: string): Promise<number | null> => {
        if (!snapshot || !id || !enabled) return null
        setCommitting(true)
        setError(null)
        setCommitFailure(null)
        try {
            autosave.schedule(snapshot)
            const rev = await autosave.flush()
            if (rev == null) throw new Error(t('versionDraft.nothingToCommit', { version: publishedVersion }))
            const trimmed = message.trim()
            const { version } = await commitDraft(await getAccessTokenSilently(), type, id, { rev, ...(trimmed ? { message: trimmed } : {}) })
            reset({ baseVersion: version, rev: null })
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

    const discard = async () => {
        if (!id) return false
        setError(null)
        try {
            const rev = await autosave.flush()
            const state = await discardDraft(await getAccessTokenSilently(), type, id, rev)
            open({ publishedVersion: state.publishedVersion, draft: null })
            return true
        } catch (e) {
            setError(errorText(e) ?? t('versionDraft.commitFailed'))
            return false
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
