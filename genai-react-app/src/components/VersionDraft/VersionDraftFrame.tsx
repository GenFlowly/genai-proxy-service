import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { VersionCommitBar, VersionCommitPanel, useVersionCommit } from '@genflowly/component-library'
import type { VersionCommitAction } from '@genflowly/component-library'
import ConfirmDialog from '../common/ConfirmDialog/ConfirmDialog'
import { detailStyles } from '../DetailPage/DetailParts'
import { useToast } from '../../context/ToastContext'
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
    const { showToast } = useToast()
    const [discarding, setDiscarding] = useState(false)

    if (!draft.snapshot) return <div className={detailStyles.state}>{t('versionDraft.loading')}</div>

    const onCommit = async (message: string) => {
        const version = await draft.commit(message)
        if (version != null) onCommitted(version)
    }
    // A refused discard says why under the bar.
    const discard = async () => {
        if (await draft.discard() === 'savedElsewhere') showToast(t('versionDraft.discardedForOther'))
        setDiscarding(false)
    }
    const menuActions: VersionCommitAction[] = [
        { label: t('versionDraft.close'), onClick: () => { if (!draft.committing) onClose() }, testId: `${testId}-close` },
        ...(draft.canDiscard ? [{ label: t('versionDraft.discard'), onClick: () => { if (!draft.committing) setDiscarding(true) }, danger: true, testId: `${testId}-discard` }] : []),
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
            {discarding && (
                <ConfirmDialog
                    title={t('versionDraft.discard')}
                    message={t('versionDraft.discardConfirm')}
                    confirmLabel={t('versionDraft.discardButton')}
                    busyLabel={t('versionDraft.discarding')}
                    onConfirm={discard}
                    onClose={() => setDiscarding(false)}
                    data-testid={`${testId}-discard-confirm`}
                />
            )}
        </div>
    )
}
