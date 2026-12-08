import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { InputTextWithHint, PillButton, TextEditor } from '@genflowly/component-library'
import { detailStyles } from '../../components/DetailPage/DetailParts'
import { useAuth } from '../../context/AuthContext'
import { useDraftAutosave } from '../../hooks/useDraftAutosave'
import { InstructionResponse } from '../../models/instruction.models'
import { DraftState, commitDraft, discardDraft, getDraft, restoreVersion } from '../../services/versioningService'
import styles from './InstructionDraftEditor.module.scss'

/** An instruction as a version keeps it. */
export interface InstructionSnapshot {
    name: string
    instruction: string
}

export interface InstructionDraftEditorProps {
    /** The published instruction: your draft is counted against it. */
    instruction: InstructionResponse
    /** An older version to put into your draft (asks first when you already have one). */
    restoreFrom?: InstructionResponse
    narrow: boolean
    /** Back: your draft stays. */
    onClose: () => void
    onCommitted: (version: number) => void
    'data-testid'?: string
}

function errorText(error: unknown): string | null {
    return error instanceof Error ? error.message : null
}

/**
 * Editing an instruction you may change: every edit saves your draft a
 * moment later, and Commit (with an optional message) makes it the next
 * version, the one chats and agents use.
 */
export default function InstructionDraftEditor({
    instruction, restoreFrom, narrow, onClose, onCommitted, 'data-testid': testId = 'instruction-draft',
}: InstructionDraftEditorProps): React.ReactElement {
    const { t } = useTranslation()
    const { getAccessTokenSilently } = useAuth()
    const id = instruction.id
    const published: InstructionSnapshot = { name: instruction.name, instruction: instruction.instruction }
    const publishedRef = useRef(published)
    publishedRef.current = published

    const [snapshot, setSnapshot] = useState<InstructionSnapshot | null>(null)
    const [draftBase, setDraftBase] = useState<number | null>(null)
    const [replacing, setReplacing] = useState<{ version: number; rev: number } | null>(null)
    const [confirmingDiscard, setConfirmingDiscard] = useState(false)
    const [message, setMessage] = useState('')
    const [committing, setCommitting] = useState(false)
    const [error, setError] = useState<string | null>(null)

    const autosave = useDraftAutosave<InstructionSnapshot>({
        type: 'instructions',
        id,
        getToken: getAccessTokenSilently,
        matchesPublished: draft => draft.name === publishedRef.current.name && draft.instruction === publishedRef.current.instruction,
    })
    const { reset } = autosave

    const open = useCallback((state: DraftState<InstructionSnapshot>) => {
        const saved = state.draft && state.snapshot ? state.snapshot : null
        setSnapshot(saved ?? publishedRef.current)
        setDraftBase(saved && state.draft ? state.draft.baseVersion : null)
        reset({ baseVersion: state.draft?.baseVersion ?? state.publishedVersion, rev: state.draft?.rev ?? null, snapshot: saved ?? undefined })
    }, [reset])

    const restore = useCallback(async (version: number, rev: number | null) => {
        open(await restoreVersion<InstructionSnapshot>(await getAccessTokenSilently(), 'instructions', id, { version, rev }))
    }, [getAccessTokenSilently, id, open])

    const restoreVersionNumber = restoreFrom && restoreFrom.version !== instruction.version ? restoreFrom.version : null
    useEffect(() => {
        let cancelled = false
        const load = async () => {
            try {
                const state = await getDraft<InstructionSnapshot>(await getAccessTokenSilently(), 'instructions', id)
                if (cancelled) return
                if (restoreVersionNumber == null) open(state)
                else if (state.draft) {
                    open(state)
                    setReplacing({ version: restoreVersionNumber, rev: state.draft.rev })
                } else await restore(restoreVersionNumber, null)
            } catch (e) {
                if (cancelled) return
                setError(errorText(e))
                open({ publishedVersion: instruction.version, draft: null })
            }
        }
        load()
        return () => { cancelled = true }
        // eslint-disable-next-line react-hooks/exhaustive-deps -- once per instruction and starting point
    }, [id, restoreVersionNumber])

    const update = (next: InstructionSnapshot) => {
        setSnapshot(next)
        autosave.schedule(next)
    }

    const changed = !!snapshot && (snapshot.name !== published.name || snapshot.instruction !== published.instruction)
    const nextVersion = instruction.version + 1
    const stale = draftBase != null && draftBase < instruction.version

    const commit = async () => {
        if (!snapshot) return
        setCommitting(true)
        setError(null)
        try {
            autosave.schedule(snapshot)
            const rev = await autosave.flush()
            if (rev == null) throw new Error(t('instructionDraft.nothingToCommit', { version: instruction.version }))
            const trimmed = message.trim()
            const { version } = await commitDraft(await getAccessTokenSilently(), 'instructions', id, { rev, ...(trimmed ? { message: trimmed } : {}) })
            reset({ baseVersion: version, rev: null })
            onCommitted(version)
        } catch (e) {
            setError(errorText(e) ?? t('instructionDraft.commitFailed'))
        } finally {
            setCommitting(false)
        }
    }

    const discard = async () => {
        setError(null)
        try {
            const rev = await autosave.flush()
            const state = await discardDraft(await getAccessTokenSilently(), 'instructions', id, rev)
            open({ publishedVersion: state.publishedVersion, draft: null })
            setConfirmingDiscard(false)
        } catch (e) {
            setError(errorText(e) ?? t('instructionDraft.commitFailed'))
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

    if (!snapshot) return <div className={detailStyles.state}>{t('instructionDraft.loading')}</div>

    const status = changed
        ? t('instructionDraft.changesSince', { version: draftBase ?? instruction.version })
        : t('instructionDraft.current', { version: instruction.version })
    const saveState = autosave.status === 'saving' ? t('instructionDraft.saving')
        : autosave.status === 'saved' ? t('instructionDraft.saved')
            : autosave.status === 'failed' ? t('instructionDraft.failed') : null
    const shownError = error
        ?? (autosave.status === 'failed' ? autosave.error : null)
        ?? (stale ? t('serverMessages.VERSION_CHANGED_SINCE_DRAFT', { base: draftBase, current: instruction.version }) : null)

    return (
        <div className={styles.editor} data-testid={testId}>
            {replacing && (
                <div className={styles.notice} role="status" data-testid={`${testId}-replace`}>
                    <span>{t('instructionDraft.restoreConfirm', { version: replacing.version })}</span>
                    <button type="button" className={styles.textButton} onClick={replaceDraft}>{t('instructionDraft.restoreYes')}</button>
                    <button type="button" className={styles.textButton} onClick={() => setReplacing(null)}>{t('instructionDraft.keepDraft')}</button>
                </div>
            )}
            <InputTextWithHint
                hint={t('instructionDetail.instructionDetailPage.nameHint')}
                placeholder={t('instructionDetail.instructionDetailPage.namePlaceholder')}
                value={snapshot.name}
                onChange={(event: React.ChangeEvent<HTMLInputElement>) => update({ ...snapshot, name: event.target.value })}
            />
            <TextEditor
                id={`${testId}-editor`}
                value={snapshot.instruction}
                onChange={(value: string) => update({ ...snapshot, instruction: value })}
                disableCache
                height={narrow ? '50vh' : '480px'}
                fullWidth
                data-testid={`${testId}-text`}
            />
            <div className={styles.status} data-testid={`${testId}-status`}>
                <span className={changed ? styles.draft : undefined}>{status}</span>
                {saveState && <span className={autosave.status === 'failed' ? styles.failed : styles.muted}>{saveState}</span>}
                {autosave.hasDraft && (confirmingDiscard ? (
                    <span className={styles.confirm}>
                        {t('instructionDraft.discardConfirm')}
                        <button type="button" className={styles.textButton} onClick={discard} data-testid={`${testId}-discard-confirm`}>
                            {t('instructionDraft.discardYes')}
                        </button>
                        <button type="button" className={styles.textButton} onClick={() => setConfirmingDiscard(false)}>
                            {t('instructionDraft.cancel')}
                        </button>
                    </span>
                ) : (
                    <button type="button" className={styles.textButton} onClick={() => setConfirmingDiscard(true)} data-testid={`${testId}-discard`}>
                        {t('instructionDraft.discard')}
                    </button>
                ))}
            </div>
            {shownError && <p className={styles.error} role="alert">{shownError}</p>}
            <input
                className={styles.message}
                value={message}
                maxLength={500}
                placeholder={t('instructionDraft.message')}
                aria-label={t('instructionDraft.message')}
                onChange={event => setMessage(event.target.value)}
                onKeyDown={event => { if (event.key === 'Enter' && changed && !committing) commit() }}
                data-testid={`${testId}-message`}
            />
            <p className={styles.hint}>{t('instructionDraft.hint', { version: nextVersion })}</p>
            <div className={narrow ? detailStyles.stickyActions : detailStyles.desktopActions}>
                <PillButton variant="secondary" label={t('instructionDraft.back')} onClick={onClose} disabled={committing} />
                <PillButton
                    label={committing ? t('instructionDraft.committing') : t('instructionDraft.commit', { version: nextVersion })}
                    onClick={commit}
                    disabled={committing || !changed || !snapshot.instruction.trim()}
                    data-testid={`${testId}-commit`}
                />
            </div>
        </div>
    )
}
