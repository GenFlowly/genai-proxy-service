import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useAuth } from '../context/AuthContext'
import { useDraftAutosave } from './useDraftAutosave'
import { DraftState, VersionedType, VersioningError, commitDraft, discardDraft, getDraft, restoreVersion } from '../services/versioningService'

interface Options<T> {
    type: VersionedType
    id: string
    /** The published item: the draft is counted against it. */
    published: T
    publishedVersion: number
    /** An older version to put into the draft (asks first when there is one). */
    restoreFrom?: number | null
    /** Whether two snapshots are the same item. */
    same: (a: T, b: T) => boolean
    /** A commit was refused because the item changed since: reload it. */
    onStale?: () => void
}

function errorText(error: unknown): string | null {
    return error instanceof Error ? error.message : null
}

/**
 * Your draft of a versioned item: opens on it (or the published item), saves
 * every edit a moment later, and commits it with an optional message. A
 * draft from before the latest version says so; an older version restored
 * into it asks first when you already have one.
 */
export function useVersionedDraft<T>({ type, id, published, publishedVersion, restoreFrom, same, onStale }: Options<T>) {
    const { t } = useTranslation()
    const { getAccessTokenSilently } = useAuth()
    const publishedRef = useRef(published)
    publishedRef.current = published

    const [snapshot, setSnapshot] = useState<T | null>(null)
    const [draftBase, setDraftBase] = useState<number | null>(null)
    const [replacing, setReplacing] = useState<{ version: number; rev: number } | null>(null)
    const [committing, setCommitting] = useState(false)
    const [error, setError] = useState<string | null>(null)

    const autosave = useDraftAutosave<T>({
        type,
        id,
        getToken: getAccessTokenSilently,
        matchesPublished: draft => same(draft, publishedRef.current),
    })
    const { reset } = autosave

    const open = useCallback((state: DraftState<T>) => {
        const saved = state.draft && state.snapshot ? state.snapshot : null
        setSnapshot(saved ?? publishedRef.current)
        setDraftBase(saved && state.draft ? state.draft.baseVersion : null)
        reset({ baseVersion: state.draft?.baseVersion ?? state.publishedVersion, rev: state.draft?.rev ?? null, snapshot: saved ?? undefined })
    }, [reset])

    const restore = useCallback(async (version: number, rev: number | null) => {
        open(await restoreVersion<T>(await getAccessTokenSilently(), type, id, { version, rev }))
    }, [getAccessTokenSilently, type, id, open])

    const restoring = restoreFrom != null && restoreFrom !== publishedVersion ? restoreFrom : null
    useEffect(() => {
        let cancelled = false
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
    }, [type, id, restoring])

    const update = (next: T) => {
        setSnapshot(next)
        autosave.schedule(next)
    }

    /** Commits the draft as it is now; the new version's number, or null (the error says why). */
    const commit = async (message: string): Promise<number | null> => {
        if (!snapshot) return null
        setCommitting(true)
        setError(null)
        try {
            autosave.schedule(snapshot)
            const rev = await autosave.flush()
            if (rev == null) throw new Error(t('versionDraft.nothingToCommit', { version: publishedVersion }))
            const trimmed = message.trim()
            const { version } = await commitDraft(await getAccessTokenSilently(), type, id, { rev, ...(trimmed ? { message: trimmed } : {}) })
            reset({ baseVersion: version, rev: null })
            return version
        } catch (e) {
            setError(errorText(e) ?? t('versionDraft.commitFailed'))
            if (e instanceof VersioningError && e.status === 409) onStale?.()
            return null
        } finally {
            setCommitting(false)
        }
    }

    const discard = async () => {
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
    const stale = draftBase != null && draftBase < publishedVersion
    const shownError = error
        ?? (autosave.status === 'failed' ? autosave.error : null)
        ?? (stale ? t('serverMessages.VERSION_CHANGED_SINCE_DRAFT', { base: draftBase, current: publishedVersion }) : null)

    return {
        snapshot,
        update,
        changed,
        draftBase,
        publishedVersion,
        error: shownError,
        status: autosave.status,
        hasDraft: autosave.hasDraft,
        replacing,
        replaceDraft,
        keepDraft: () => setReplacing(null),
        committing,
        commit,
        discard,
    }
}

export type VersionedDraft<T> = ReturnType<typeof useVersionedDraft<T>>
