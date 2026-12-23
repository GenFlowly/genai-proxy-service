import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { useTranslation } from 'react-i18next'
import { BlockEditor, PartBox } from '@genflowly/component-library'
import type { BlockEditorHandle, BlockEditorProps, BoxBlock } from '@genflowly/component-library'
import { InstructionPartResponse } from '../../models/instruction.models'
import { InstructionSnapshot, partBlockCount } from './instructionModel'
import { partPath } from './instructionPaths'
import { boxPart } from './partInfo'
import styles from './InstructionSheet.module.scss'

export interface InstructionSheetProps {
    snapshot: InstructionSnapshot
    /** Left out, the sheet is read-only: a past version, or an instruction shared to view. */
    onChange?: (next: InstructionSnapshot) => void
    /** "Not committed yet · only you can see it", or "v4 · committed Nov 30 · created by nkrt". */
    meta: string
    /** The parts its boxes name, as the instruction's response lists them. */
    parts: InstructionPartResponse[]
    'data-testid'?: string
}

/**
 * The instruction as one document: its name, a line about its version, the
 * text with its part boxes, and the word count.
 */
export default function InstructionSheet({ snapshot, onChange, meta, parts, 'data-testid': testId = 'instruction-sheet' }: InstructionSheetProps): React.ReactElement {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const editor = useRef<BlockEditorHandle>(null)
    const [words, setWords] = useState(0)
    const readOnly = !onChange
    const partsRef = useRef(parts)
    partsRef.current = parts

    useEffect(() => {
        setWords(editor.current?.wordCount() ?? 0)
    }, [snapshot.blocks])

    const partText = useCallback((block: BoxBlock) => {
        if (block.type === 'newpart') return block.text
        return partsRef.current.find(part => part.partId === block.partId)?.text ?? ''
    }, [])

    const renderPart = useCallback<BlockEditorProps['renderPart']>((block, index) => {
        if (block.type !== 'part') return null
        const info = partsRef.current.find(part => part.partId === block.partId)
        return (
            <PartBox
                part={boxPart(block.partId, info)}
                mode={{ version: block.version }}
                savedText={info?.text ?? ''}
                editable={false}
                readOnly={readOnly}
                onOpenPart={() => navigate(partPath(block.partId))}
                data-testid={`part-box-${index}`}
            />
        )
    }, [navigate, readOnly])

    const boxes = partBlockCount(snapshot.blocks)

    return (
        <article className={styles.sheet} data-testid={testId}>
            <input
                className={styles.title}
                value={snapshot.name}
                placeholder={t('instructionsPage.sheet.titlePlaceholder')}
                aria-label={t('instructionsPage.sheet.titleLabel')}
                readOnly={readOnly}
                onChange={event => onChange?.({ ...snapshot, name: event.target.value })}
                data-testid={`${testId}-title`}
            />
            <p className={styles.meta} data-testid={`${testId}-meta`}>{meta}</p>
            <BlockEditor
                ref={editor}
                value={snapshot.blocks}
                onChange={blocks => onChange?.({ ...snapshot, blocks })}
                renderPart={renderPart}
                partText={partText}
                placeholder={t('instructionsPage.sheet.placeholder')}
                readOnly={readOnly}
                labels={{ editor: t('instructionsPage.sheet.editorLabel') }}
                className={styles.editor}
                data-testid={`${testId}-editor`}
            />
            <div className={styles.foot} data-testid={`${testId}-foot`}>
                {words > 0 && (
                    <span data-testid={`${testId}-words`}>
                        {t('instructionsPage.sheet.words', { count: words })}
                        {boxes > 0 ? ` · ${t('instructionsPage.sheet.parts', { count: boxes })}` : ''}
                    </span>
                )}
            </div>
        </article>
    )
}
