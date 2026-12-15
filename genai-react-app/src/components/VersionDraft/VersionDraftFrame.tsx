import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { PillButton } from '@genflowly/component-library'
import { detailStyles } from '../DetailPage/DetailParts'
import { VersionedDraft } from '../../hooks/useVersionedDraft'
import styles from './VersionDraftFrame.module.scss'

export interface VersionDraftFrameProps<T> {
    draft: VersionedDraft<T>
    narrow: boolean
    /** The item's own fields, edited into the draft. */
    children: React.ReactNode
    /** Whether the draft can't be committed as it is (blank text). */
    invalid?: boolean
    /** Back: the draft stays. */
    onClose: () => void
    onCommitted: (version: number) => void
    'data-testid': string
}

/**
 * The frame around a versioned item's editor: whether you have a draft and
 * how its autosave went, Discard, a warning when a newer version was
 * committed, an optional commit message, Back and Commit.
 */
export default function VersionDraftFrame<T>({
    draft, narrow, children, invalid = false, onClose, onCommitted, 'data-testid': testId,
}: VersionDraftFrameProps<T>): React.ReactElement {
    const { t } = useTranslation()
    const [message, setMessage] = useState('')
    const [confirmingDiscard, setConfirmingDiscard] = useState(false)

    if (!draft.snapshot) return <div className={detailStyles.state}>{t('versionDraft.loading')}</div>

    const nextVersion = draft.publishedVersion + 1
    const canCommit = draft.changed && !invalid && !draft.committing
    const commit = async () => {
        const version = await draft.commit(message)
        if (version != null) onCommitted(version)
    }
    const discard = async () => {
        if (await draft.discard()) setConfirmingDiscard(false)
    }
    const saveState = draft.status === 'saving' ? t('versionDraft.saving')
        : draft.status === 'saved' ? t('versionDraft.saved')
            : draft.status === 'failed' ? t('versionDraft.failed') : null

    return (
        <div className={styles.editor} data-testid={testId}>
            {draft.replacing && (
                <div className={styles.notice} role="status" data-testid={`${testId}-replace`}>
                    <span>{t('versionDraft.restoreConfirm', { version: draft.replacing.version })}</span>
                    <button type="button" className={styles.textButton} onClick={draft.replaceDraft}>{t('versionDraft.restoreYes')}</button>
                    <button type="button" className={styles.textButton} onClick={draft.keepDraft}>{t('versionDraft.keepDraft')}</button>
                </div>
            )}
            {children}
            <div className={styles.status} data-testid={`${testId}-status`}>
                <span className={draft.changed ? styles.draft : undefined}>
                    {draft.changed
                        ? t('versionDraft.changesSince', { version: draft.draftBase ?? draft.publishedVersion })
                        : t('versionDraft.current', { version: draft.publishedVersion })}
                </span>
                {saveState && <span className={draft.status === 'failed' ? styles.failed : styles.muted}>{saveState}</span>}
                {draft.hasDraft && (confirmingDiscard ? (
                    <span className={styles.confirm}>
                        {t('versionDraft.discardConfirm')}
                        <button type="button" className={styles.textButton} onClick={discard} data-testid={`${testId}-discard-confirm`}>
                            {t('versionDraft.discardYes')}
                        </button>
                        <button type="button" className={styles.textButton} onClick={() => setConfirmingDiscard(false)}>
                            {t('versionDraft.cancel')}
                        </button>
                    </span>
                ) : (
                    <button type="button" className={styles.textButton} onClick={() => setConfirmingDiscard(true)} data-testid={`${testId}-discard`}>
                        {t('versionDraft.discard')}
                    </button>
                ))}
            </div>
            {draft.error && <p className={styles.error} role="alert">{draft.error}</p>}
            <input
                className={styles.message}
                value={message}
                maxLength={500}
                placeholder={t('versionDraft.message')}
                aria-label={t('versionDraft.message')}
                onChange={event => setMessage(event.target.value)}
                onKeyDown={event => { if (event.key === 'Enter' && canCommit) commit() }}
                data-testid={`${testId}-message`}
            />
            <p className={styles.hint}>{t('versionDraft.hint', { version: nextVersion })}</p>
            <div className={narrow ? detailStyles.stickyActions : detailStyles.desktopActions}>
                <PillButton variant="secondary" label={t('versionDraft.back')} onClick={onClose} disabled={draft.committing} />
                <PillButton
                    label={draft.committing ? t('versionDraft.committing') : t('versionDraft.commit', { version: nextVersion })}
                    onClick={commit}
                    disabled={!canCommit}
                    data-testid={`${testId}-commit`}
                />
            </div>
        </div>
    )
}
