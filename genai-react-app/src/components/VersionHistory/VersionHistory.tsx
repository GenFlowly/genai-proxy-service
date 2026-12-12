import React, { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { DiffText, Timeline, TimelineEntry, detailStyles } from '../DetailPage/DetailParts'
import { useAuth } from '../../context/AuthContext'
import {
    DraftSummary,
    VersionedType,
    VersionSummary,
    discardDraft,
    getVersion,
    getVersionHistory,
    restoreVersion,
} from '../../services/versioningService'
import { formatServerDateTime } from '../../utils/timeUtils'
import styles from './VersionHistory.module.scss'

export interface VersionHistoryProps {
    type: VersionedType
    entityId: string
    /** Whether you may restore versions into your draft. */
    editable: boolean
    /** After Restore put [version] into your draft: open the editor on it. */
    onRestored?: (version: number) => void
    /**
     * What a kind of item adds to a version: facts shown first, and its own
     * title, chat, inference link or lines above the actions (a memory: what
     * it was learned from, where it moved).
     */
    describe?: (summary: VersionSummary) => Partial<Pick<TimelineEntry, 'title' | 'conversation' | 'facts' | 'extra' | 'inference'>>
    /** How a linked chat reads when it has no title, or is gone. */
    conversationLabels?: { untitled: string; deleted: string }
    /** Opens the editor on your draft. */
    onOpenDraft?: () => void
    /** Where a version is shown on its own; adds a View link to each older one. */
    viewPath?: (version: number) => string
    'data-testid'?: string
}

const PAGE = 50

/**
 * Every version of an item, newest first: why it was made, who made it and
 * its commit message. Tick two to compare them; restore one into your draft.
 * The same for agents, instructions and memories.
 */
export default function VersionHistory({
    type, entityId, editable, onRestored, describe, conversationLabels, onOpenDraft, viewPath, 'data-testid': testId = 'version-history',
}: VersionHistoryProps): React.ReactElement {
    const { t } = useTranslation()
    const { getAccessTokenSilently } = useAuth()
    const [versions, setVersions] = useState<VersionSummary[]>([])
    const [published, setPublished] = useState<number | null>(null)
    const [draft, setDraft] = useState<DraftSummary | null>(null)
    const [nextBefore, setNextBefore] = useState<number | null>(null)
    const [loading, setLoading] = useState(true)
    const [error, setError] = useState<string | null>(null)
    const [picked, setPicked] = useState<number[]>([])
    const [texts, setTexts] = useState<Record<number, string>>({})
    const [confirming, setConfirming] = useState<number | null>(null)
    const [restoring, setRestoring] = useState(false)
    const [confirmingDiscard, setConfirmingDiscard] = useState(false)

    const load = useCallback(async (before: number | null) => {
        setLoading(true)
        try {
            const page = await getVersionHistory(await getAccessTokenSilently(), type, entityId, before, PAGE)
            setVersions(current => (before == null ? page.versions : [...current, ...page.versions]))
            setPublished(page.publishedVersion)
            setDraft(page.draft ?? null)
            setNextBefore(page.nextBefore ?? null)
            setError(null)
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e))
        } finally {
            setLoading(false)
        }
    }, [type, entityId, getAccessTokenSilently])

    useEffect(() => { load(null) }, [load])

    // The two versions picked, older first.
    const pair = useMemo(() => [...picked].sort((a, b) => a - b), [picked])
    useEffect(() => {
        const missing = pair.filter(v => texts[v] === undefined)
        if (pair.length < 2 || missing.length === 0) return
        let cancelled = false
        const fetchTexts = async () => {
            try {
                const token = await getAccessTokenSilently()
                const loaded = await Promise.all(missing.map(v => getVersion(token, type, entityId, v)))
                if (!cancelled) setTexts(current => ({ ...current, ...Object.fromEntries(loaded.map(d => [d.summary.version, d.text])) }))
            } catch (e) {
                if (!cancelled) setError(e instanceof Error ? e.message : String(e))
            }
        }
        fetchTexts()
        return () => { cancelled = true }
    }, [pair, texts, type, entityId, getAccessTokenSilently])

    const togglePick = (version: number) =>
        setPicked(current => current.includes(version)
            ? current.filter(v => v !== version)
            : [...current, version].slice(-2))

    const restore = async (version: number) => {
        setRestoring(true)
        try {
            await restoreVersion(await getAccessTokenSilently(), type, entityId, { version, rev: draft?.rev ?? null })
            setConfirming(null)
            onRestored?.(version)
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e))
        } finally {
            setRestoring(false)
        }
    }

    const discard = async () => {
        if (!draft) return
        setRestoring(true)
        try {
            await discardDraft(await getAccessTokenSilently(), type, entityId, draft.rev)
            setConfirmingDiscard(false)
            await load(null)
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e))
        } finally {
            setRestoring(false)
        }
    }

    const title = (summary: VersionSummary): string => {
        const details = summary.details ?? {}
        switch (summary.reason) {
            case 'BASELINE': return t('versionHistory.reason.baseline')
            case 'CREATED': return t('versionHistory.reason.created')
            case 'RESTORED': return t('versionHistory.reason.restored', { version: details.restoredFrom ?? '?' })
            case 'FORKED': return t(type === 'agents' ? 'versionHistory.reason.forked' : 'versionHistory.reason.forkedCopy', { version: details.forkedFromVersion ?? '?' })
            case 'IMPORTED': return t('versionHistory.reason.imported')
            case 'ADMIN': return t('versionHistory.reason.admin')
            case 'SYSTEM': return t('versionHistory.reason.system')
            case 'LEARNED': return t('versionHistory.reason.learned')
            case 'MOVED': return t('versionHistory.reason.moved')
            case 'COPIED': return t('versionHistory.reason.copied')
            case 'REMOVED_FROM_PROJECT': return t('versionHistory.reason.removedFromProject')
            default: return t('versionHistory.reason.committed')
        }
    }

    const entries: TimelineEntry[] = versions.map(summary => {
        const current = summary.version === published
        const described = describe?.(summary) ?? {}
        const facts: TimelineEntry['facts'] = [...(described.facts ?? [])]
        if (summary.message) facts.push({ label: t('versionHistory.message'), value: summary.message })
        const author = summary.authorName ?? (summary.authorId === 'System' ? t('versionHistory.system') : null)
        if (author) facts.push({ label: t('versionHistory.by'), value: author })
        return {
            key: `v${summary.version}`,
            title: described.title ?? title(summary),
            conversation: described.conversation,
            inference: described.inference,
            badge: current ? t('versionHistory.publishedBadge', { version: summary.version }) : `v${summary.version}`,
            current,
            date: summary.createdAt ? formatServerDateTime(summary.createdAt) : '',
            facts,
            view: viewPath && !current
                ? { label: t('versionHistory.view', { version: summary.version }), to: viewPath(summary.version) }
                : undefined,
            extra: (
                <>
                {described.extra}
                <div className={styles.actions}>
                    <label className={styles.pick}>
                        <input
                            type="checkbox"
                            checked={picked.includes(summary.version)}
                            onChange={() => togglePick(summary.version)}
                            data-testid={`${testId}-pick-${summary.version}`}
                        />
                        {t('versionHistory.compare')}
                    </label>
                    {editable && (!current || draft) && (confirming === summary.version ? (
                        <span className={styles.confirm} data-testid={`${testId}-confirm-${summary.version}`}>
                            {t(draft ? 'versionHistory.restoreReplaces' : 'versionHistory.restoreInto', { version: summary.version })}
                            <button
                                type="button"
                                className={styles.textButton}
                                disabled={restoring}
                                onClick={() => restore(summary.version)}
                                data-testid={`${testId}-restore-confirm-${summary.version}`}
                            >
                                {t('versionHistory.restore')}
                            </button>
                            <button type="button" className={styles.textButton} onClick={() => setConfirming(null)}>
                                {t('versionHistory.cancel')}
                            </button>
                        </span>
                    ) : (
                        <button
                            type="button"
                            className={styles.textButton}
                            onClick={() => setConfirming(summary.version)}
                            data-testid={`${testId}-restore-${summary.version}`}
                        >
                            {t('versionHistory.restoreVersion', { version: summary.version })}
                        </button>
                    ))}
                </div>
                </>
            ),
        }
    })

    const [older, newer] = pair
    const compareReady = pair.length === 2 && texts[older] !== undefined && texts[newer] !== undefined

    return (
        <>
            <p className={detailStyles.intro}>{t('versionHistory.intro')}</p>
            {draft && editable && (
                <div className={styles.notice} data-testid={`${testId}-draft`}>
                    <span>{t('versionHistory.draftNotice', { version: draft.baseVersion })}</span>
                    {onOpenDraft && (
                        <button type="button" className={styles.textButton} onClick={onOpenDraft}>
                            {t('versionHistory.openDraft')}
                        </button>
                    )}
                    {confirmingDiscard ? (
                        <span className={styles.confirm} data-testid={`${testId}-discard-confirm`}>
                            {t('versionHistory.discardConfirm')}
                            <button type="button" className={styles.textButton} disabled={restoring} onClick={discard}>
                                {t('versionHistory.discard')}
                            </button>
                            <button type="button" className={styles.textButton} onClick={() => setConfirmingDiscard(false)}>
                                {t('versionHistory.cancel')}
                            </button>
                        </span>
                    ) : (
                        <button
                            type="button"
                            className={styles.textButton}
                            onClick={() => setConfirmingDiscard(true)}
                            data-testid={`${testId}-discard`}
                        >
                            {t('versionHistory.discardDraft')}
                        </button>
                    )}
                </div>
            )}
            {error && <p className={styles.error} role="alert">{error}</p>}
            {pair.length === 2 && (
                <section className={styles.compare} aria-label={t('versionHistory.compareTitle', { older, newer })} data-testid={`${testId}-compare`}>
                    <div className={styles.compareHead}>
                        <span>{t('versionHistory.compareTitle', { older, newer })}</span>
                        <span className={styles.compareNote}>{t('versionHistory.compareNote')}</span>
                        <span className={styles.spacer} />
                        <button type="button" className={styles.textButton} onClick={() => setPicked([])}>
                            {t('versionHistory.closeCompare')}
                        </button>
                    </div>
                    {compareReady ? (
                        <pre className={styles.diff} data-testid={`${testId}-diff`}>
                            {texts[older] === texts[newer]
                                ? t('versionHistory.same')
                                : <DiffText before={texts[older]} after={texts[newer]} />}
                        </pre>
                    ) : (
                        <span className={detailStyles.muted}>{t('versionHistory.loading')}</span>
                    )}
                </section>
            )}
            {loading && versions.length === 0 && <div className={detailStyles.state}>{t('versionHistory.loading')}</div>}
            {versions.length > 0 && (
                <Timeline
                    entries={entries}
                    label={t('versionHistory.title')}
                    untitled={conversationLabels?.untitled ?? ''}
                    deleted={conversationLabels?.deleted ?? ''}
                />
            )}
            {nextBefore != null && (
                <button
                    type="button"
                    className={`${styles.textButton} ${styles.more}`}
                    disabled={loading}
                    onClick={() => load(nextBefore)}
                    data-testid={`${testId}-more`}
                >
                    {t('versionHistory.older')}
                </button>
            )}
        </>
    )
}
