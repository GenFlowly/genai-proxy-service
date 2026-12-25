import { createContext, useContext, useMemo } from 'react'
import {
    BlockEditor, InputSelectWithHint, InputTextWithHint, PartBox, PillButton,
    type Block, type BlockEditorPartApi, type BlockEditorProps, type BoxBlock, type PartBoxPart,
} from '@genflowly/component-library'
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

/** What the boxes read while the editor draws them: the parts, and whether edits are allowed. */
const BoxContext = createContext<{ parts: Record<string, InstructionPart>; editable: boolean }>({ parts: {}, editable: true })

const BOX_LABELS = { notShared: 'not shared with this account' }

/** A part box's row, from what the instruction says of the part; the admin's own parts read as theirs. */
function boxPart(partId: string, part: InstructionPart | undefined): PartBoxPart {
    return {
        id: partId,
        name: part?.name ?? '',
        creatorName: part?.creatorName ?? '',
        visibility: part?.role === 'OWNER' ? 'yours' : part?.visibility === 'public' ? 'public' : 'shared',
        latestVersion: part?.latestVersion ?? null,
        unavailable: part?.deleted ? 'deleted' : part?.unavailable === true,
    }
}

/** A box: the library's PartBox for a placed part; a part written in a draft only reads. */
function AdminPartBox({ block, index, api }: { block: BoxBlock; index: number; api: BlockEditorPartApi }) {
    const { parts, editable } = useContext(BoxContext)
    const testId = `part-box-${index}`
    if (block.type === 'newpart') {
        return <PartBox newPart={{ name: block.name, text: block.text, onChange: () => undefined, onCreate: () => undefined }} readOnly data-testid={testId} />
    }
    const part = parts[block.partId]
    const text = part?.text ?? ''
    return (
        <PartBox
            part={boxPart(block.partId, part)}
            labels={BOX_LABELS}
            mode={{ version: block.version }}
            savedText={text}
            onModeChange={(mode) => api.update({ ...block, version: mode.version })}
            onUpdateToLatest={() => api.update({ ...block, version: null })}
            onRemove={() => api.replaceWithText(text)}
            editable={editable}
            data-testid={testId}
        />
    )
}

const renderPart: BlockEditorProps['renderPart'] = (block, index, api) => <AdminPartBox block={block} index={index} api={api} />

/**
 * An instruction that places parts, in the library's block editor as on the website: its text
 * edited in place, each part a box that follows the part's latest version or pins one. A part's
 * text is its owner's to change; here a box can be re-pinned or removed, which turns it into a
 * text block holding that text.
 */
export default function InstructionBlocksEditor({
    name, onNameChange, blocks, onBlocksChange, parts, versions, selectedVersion, onSelectVersion,
    saving, canDelete, saveLabel, onSave, onDelete,
}: Props) {
    const context = useMemo(() => ({ parts, editable: !saving }), [parts, saving])
    const partText = (block: BoxBlock) => (block.type === 'part' ? parts[block.partId]?.text ?? '' : block.text)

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
            <BoxContext.Provider value={context}>
                <BlockEditor
                    id="admin-instruction-blocks"
                    className={styles.sheet}
                    value={blocks as Block[]}
                    onChange={(next) => onBlocksChange(next as InstructionBlock[])}
                    renderPart={renderPart}
                    partText={partText}
                    onRemoveRequest={(index) => {
                        const block = blocks[index]
                        if (block?.type === 'part') onBlocksChange(blocks.map((b, i) => (i === index ? { type: 'text', text: parts[block.partId]?.text ?? '' } : b)))
                    }}
                    readOnly={saving}
                    labels={{ editor: 'Instruction text' }}
                    data-testid="instruction-blocks-text"
                />
            </BoxContext.Provider>
            <div className={styles.actions}>
                {canDelete && (
                    <PillButton label="Delete instruction" variant="danger" size="sm" disabled={saving} onClick={onDelete} data-testid="instruction-blocks-delete" />
                )}
                <PillButton label={saveLabel} size="sm" disabled={saving || blocks.length === 0} onClick={onSave} data-testid="instruction-blocks-save" />
            </div>
        </div>
    )
}
