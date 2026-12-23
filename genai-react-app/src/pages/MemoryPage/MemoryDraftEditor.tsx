import React from 'react'
import { useTranslation } from 'react-i18next'
import { DiffText, detailStyles as styles, focusAtEnd } from '../../components/DetailPage/DetailParts'
import VersionDraftFrame from '../../components/VersionDraft/VersionDraftFrame'
import { useVersionedDraft } from '../../hooks/useVersionedDraft'
import { CustomerMemory, MemoryPlacement } from '../../models/memory.models'
import { MAX_TEXT_CHARS } from './memoryDetail'

/** A memory as a version keeps it: its text and where it applies. */
export interface MemorySnapshot {
    text: string
    placements: MemoryPlacement[]
}

const placementKey = (placements: MemoryPlacement[]) =>
    placements.map(p => `${p.projectId ?? ''}:${p.kind}`).sort().join(',')

const sameMemory = (a: MemorySnapshot, b: MemorySnapshot) =>
    a.text === b.text && placementKey(a.placements) === placementKey(b.placements)

export interface MemoryDraftEditorProps {
    memory: CustomerMemory
    /** An older version to put into your draft (asks first when you already have one). */
    restoreFrom?: number
    onShowHistory?: () => void
    onClose: () => void
    onCommitted: (version: number) => void
    /** A commit was refused because the memory changed since (something was learned): reload it. */
    onStale?: () => void
}

/**
 * Editing a memory: every edit saves your draft a moment later, and the bar's
 * Commit (with an optional message) makes it the next version, the one replies use.
 */
export default function MemoryDraftEditor({ memory, restoreFrom, onShowHistory, onClose, onCommitted, onStale }: MemoryDraftEditorProps): React.ReactElement {
    const { t } = useTranslation()
    const draft = useVersionedDraft<MemorySnapshot>({
        type: 'memories',
        id: memory.memoryId,
        published: { text: memory.text, placements: memory.placements },
        publishedVersion: memory.version,
        restoreFrom,
        same: sameMemory,
        onStale,
    })
    const snapshot = draft.snapshot
    const trimmed = snapshot?.text.trim() ?? ''
    const textChanged = !!snapshot && trimmed !== memory.text

    return (
        <VersionDraftFrame
            draft={draft}
            invalid={trimmed.length === 0 || trimmed.length > MAX_TEXT_CHARS}
            onShowHistory={onShowHistory}
            onClose={onClose}
            onCommitted={onCommitted}
            data-testid="memory-draft"
        >
            {snapshot && (
                <>
                    <div className={styles.field}>
                        <label className={styles.fieldLabel} htmlFor="memory-draft-text">{t('memoryPage.detail.textLabel')}</label>
                        <textarea
                            id="memory-draft-text"
                            className={styles.textArea}
                            value={snapshot.text}
                            maxLength={MAX_TEXT_CHARS}
                            onChange={event => draft.update({ ...snapshot, text: event.target.value })}
                            ref={focusAtEnd}
                            data-testid="memory-text"
                        />
                        <div className={styles.fieldFoot}>
                            <span>{t('memoryPage.page.kept')}</span>
                            <span className={styles.count}>{snapshot.text.length} / {MAX_TEXT_CHARS}</span>
                        </div>
                    </div>
                    {textChanged && trimmed && (
                        <section className={styles.preview} aria-label={t('memoryPage.page.yourChange')} data-testid="memory-change-preview">
                            <span className={styles.fieldLabel}>{t('memoryPage.page.yourChange')}</span>
                            <p className={styles.bigText} style={{ fontSize: '0.95rem' }}>
                                <DiffText before={memory.text} after={trimmed} />
                            </p>
                        </section>
                    )}
                </>
            )}
        </VersionDraftFrame>
    )
}
