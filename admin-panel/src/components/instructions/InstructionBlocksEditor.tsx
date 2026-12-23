import { InputSelectWithHint, InputTextWithHint, PillButton, StatusPill, TextEditor } from '@genflowly/component-library'
import { InstructionBlock, InstructionPart } from '../../models/instructions.models'
import styles from './InstructionBlocksEditor.module.css'

interface Props {
    name: string
    onNameChange: (name: string) => void
    blocks: InstructionBlock[]
    onBlocksChange: (blocks: InstructionBlock[]) => void
    /** What the account sees of each part block's part, by part id. */
    parts: Record<string, InstructionPart>
    versions: number[]
    selectedVersion?: number
    onSelectVersion: (version: number) => void
    saving: boolean
    canDelete: boolean
    saveLabel: string
    onSave: () => void
    onDelete: () => void
}

/** "Follows latest · v3", "Pinned to v2". */
function owner(part?: InstructionPart): string {
    if (part?.deleted) return 'No longer available'
    if (part?.unavailable) return part.creatorName ? `@${part.creatorName} · not shared with this account` : 'Not shared with this account'
    return part?.creatorName ? `@${part.creatorName}` : 'Owner unknown'
}

function placement(block: Extract<InstructionBlock, { type: 'part' }>, part?: InstructionPart): string {
    if (block.version != null) return `Pinned to v${block.version}`
    return part?.renderedVersion != null ? `Follows latest · v${part.renderedVersion}` : 'Follows latest'
}

/**
 * An instruction that places parts: its text blocks edited in place and each part as a read-only
 * box (name, owner, how it is placed, the text it rendered with). A part's text is its owner's to
 * change; here a box can only be removed, which turns it into a text block holding that text.
 */
export default function InstructionBlocksEditor({
    name, onNameChange, blocks, onBlocksChange, parts, versions, selectedVersion, onSelectVersion,
    saving, canDelete, saveLabel, onSave, onDelete,
}: Props) {
    const setText = (index: number, text: string) =>
        onBlocksChange(blocks.map((block, i) => (i === index ? { type: 'text', text } : block)))
    const removePart = (index: number, text: string) =>
        onBlocksChange(blocks.map((block, i) => (i === index ? { type: 'text', text } : block)))

    return (
        <div className={styles.editor} data-testid="instruction-blocks-editor">
            <div className={styles.head}>
                <InputTextWithHint
                    hint="Name"
                    layout="stacked"
                    value={name}
                    onChange={(e) => onNameChange(e.target.value)}
                    disabled={saving}
                    data-testid="instruction-blocks-name"
                />
                {versions.length > 0 && (
                    <InputSelectWithHint
                        hint="Version"
                        layout="stacked"
                        value={selectedVersion != null ? String(selectedVersion) : undefined}
                        onChange={(value) => onSelectVersion(Number(value))}
                        options={versions.map((version) => ({ label: `v${version}`, value: String(version) }))}
                        data-testid="instruction-blocks-version"
                    />
                )}
            </div>
            <div className={styles.blocks}>
                {blocks.map((block, index) => {
                    if (block.type === 'text') {
                        return (
                            <TextEditor
                                key={`text-${index}`}
                                id={`admin-instruction-block-${index}`}
                                value={block.text}
                                onChange={(text) => setText(index, text)}
                                readOnly={saving}
                                disableCache
                                data-testid={`instruction-block-text-${index}`}
                            />
                        )
                    }
                    if (block.type !== 'part') return null
                    const part = parts[block.partId]
                    const text = part?.text ?? ''
                    return (
                        <section key={`part-${block.partId}`} className={styles.part} data-testid={`instruction-part-${block.partId}`}>
                            <div className={styles.partHead}>
                                <div className={styles.partTitle}>
                                    <span className={styles.partName}>{part?.name || 'Part'}</span>
                                    <span className={styles.partMeta} data-testid={`instruction-part-owner-${block.partId}`}>{owner(part)}</span>
                                </div>
                                <StatusPill kind="locked" data-testid={`instruction-part-placement-${block.partId}`}>{placement(block, part)}</StatusPill>
                                <PillButton
                                    label="Remove"
                                    variant="secondary"
                                    size="sm"
                                    disabled={saving}
                                    onClick={() => removePart(index, text)}
                                    data-testid={`instruction-part-remove-${block.partId}`}
                                />
                            </div>
                            <div className={styles.partText} data-testid={`instruction-part-text-${block.partId}`}>{text}</div>
                        </section>
                    )
                })}
            </div>
            <div className={styles.actions}>
                {canDelete && (
                    <PillButton label="Delete instruction" variant="danger" size="sm" disabled={saving} onClick={onDelete} data-testid="instruction-blocks-delete" />
                )}
                <PillButton label={saveLabel} size="sm" disabled={saving || blocks.length === 0} onClick={onSave} data-testid="instruction-blocks-save" />
            </div>
        </div>
    )
}
