import React from 'react'
import { useTranslation } from 'react-i18next'
import { InputTextWithHint, TextEditor } from '@genflowly/component-library'
import VersionDraftFrame from '../../components/VersionDraft/VersionDraftFrame'
import { useVersionedDraft } from '../../hooks/useVersionedDraft'
import { InstructionResponse } from '../../models/instruction.models'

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
    /** A commit was refused because the instruction changed since: reload it. */
    onStale?: () => void
    'data-testid'?: string
}

const sameInstruction = (a: InstructionSnapshot, b: InstructionSnapshot) => a.name === b.name && a.instruction === b.instruction

/**
 * Editing an instruction you may change: every edit saves your draft a
 * moment later, and Commit (with an optional message) makes it the next
 * version, the one chats and agents use.
 */
export default function InstructionDraftEditor({
    instruction, restoreFrom, narrow, onClose, onCommitted, onStale, 'data-testid': testId = 'instruction-draft',
}: InstructionDraftEditorProps): React.ReactElement {
    const { t } = useTranslation()
    const draft = useVersionedDraft<InstructionSnapshot>({
        type: 'instructions',
        id: instruction.id,
        published: { name: instruction.name, instruction: instruction.instruction },
        publishedVersion: instruction.version,
        restoreFrom: restoreFrom?.version,
        same: sameInstruction,
        onStale,
    })
    const snapshot = draft.snapshot

    return (
        <VersionDraftFrame
            draft={draft}
            narrow={narrow}
            invalid={!snapshot?.instruction.trim()}
            onClose={onClose}
            onCommitted={onCommitted}
            data-testid={testId}
        >
            {snapshot && (
                <>
                    <InputTextWithHint
                        hint={t('instructionDetail.instructionDetailPage.nameHint')}
                        placeholder={t('instructionDetail.instructionDetailPage.namePlaceholder')}
                        value={snapshot.name}
                        onChange={(event: React.ChangeEvent<HTMLInputElement>) => draft.update({ ...snapshot, name: event.target.value })}
                    />
                    <TextEditor
                        id={`${testId}-editor`}
                        value={snapshot.instruction}
                        onChange={(value: string) => draft.update({ ...snapshot, instruction: value })}
                        disableCache
                        height={narrow ? '50vh' : '480px'}
                        fullWidth
                        data-testid={`${testId}-text`}
                    />
                </>
            )}
        </VersionDraftFrame>
    )
}
