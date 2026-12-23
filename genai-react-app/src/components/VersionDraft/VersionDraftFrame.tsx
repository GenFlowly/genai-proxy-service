import React from 'react'
import { useTranslation } from 'react-i18next'
import { VersionCommitBar, VersionCommitPanel, useVersionCommit } from '@genflowly/component-library'
import type { VersionCommitAction } from '@genflowly/component-library'
import { detailStyles } from '../DetailPage/DetailParts'
import { VersionedDraft } from '../../hooks/useVersionedDraft'
import styles from './VersionDraftFrame.module.scss'

export interface VersionDraftFrameProps<T> {
    draft: VersionedDraft<T>
    /** The item's own fields, edited into the draft. */
    children: React.ReactNode
    /** Whether the draft can't be committed as it is (blank text). */
    invalid?: boolean
    /** Adds History to the bar. */
    onShowHistory?: () => void
    /** Close editor: the draft stays. */
    onClose: () => void
    onCommitted: (version: number) => void
    'data-testid': string
}

/**
 * The frame around a versioned item's editor: the shared commit bar (the
 * version or your draft and how its autosave went, History, Close editor and
 * Discard draft in its menu, Commit) with the commit strip under it, and a
 * warning when a newer version was committed.
 */
export default function VersionDraftFrame<T>({
    draft, children, invalid = false, onShowHistory, onClose, onCommitted, 'data-testid': testId,
}: VersionDraftFrameProps<T>): React.ReactElement {
    const { t } = useTranslation()
    const commit = useVersionCommit({ resetKey: draft.publishedVersion, committing: draft.committing })

    if (!draft.snapshot) return <div className={detailStyles.state}>{t('versionDraft.loading')}</div>

    const onCommit = async (message: string) => {
        const version = await draft.commit(message)
        if (version != null) onCommitted(version)
    }
    const discard = async () => {
        if (!draft.committing && window.confirm(t('versionDraft.discardConfirm'))) await draft.discard()
    }
    const menuActions: VersionCommitAction[] = [
        { label: t('versionDraft.close'), onClick: () => { if (!draft.committing) onClose() }, testId: `${testId}-close` },
        ...(draft.hasDraft ? [{ label: t('versionDraft.discard'), onClick: discard, danger: true, testId: `${testId}-discard` }] : []),
    ]
    const barProps = {
        commit,
        version: draft.publishedVersion,
        changed: draft.changed,
        valid: !invalid && !draft.stale,
        committing: draft.committing,
        onCommit,
        'data-testid': testId,
    }

    return (
        <div className={styles.editor} data-testid={testId}>
            <div className={styles.bar}>
                <VersionCommitBar
                    {...barProps}
                    draftFrom={draft.stale ? draft.draftBase ?? undefined : undefined}
                    draftStatus={draft.status}
                    onShowHistory={onShowHistory}
                    menuActions={menuActions}
                />
            </div>
            <VersionCommitPanel {...barProps} />
            {draft.replacing && (
                <div className={styles.notice} role="status" data-testid={`${testId}-replace`}>
                    <span>{t('versionDraft.restoreConfirm', { version: draft.replacing.version })}</span>
                    <button type="button" className={styles.textButton} onClick={draft.replaceDraft}>{t('versionDraft.restoreYes')}</button>
                    <button type="button" className={styles.textButton} onClick={draft.keepDraft}>{t('versionDraft.keepDraft')}</button>
                </div>
            )}
            {draft.error && <p className={styles.error} role="alert">{draft.error}</p>}
            {children}
        </div>
    )
}
