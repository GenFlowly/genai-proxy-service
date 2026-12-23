import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { InstructionEditor, PillButton, StatusPill } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { blocksOf, hasParts, latestOwnedInstructions } from '../lib/instructions'
import { InstructionBlock, InstructionPart, InstructionResponse } from '../models/instructions.models'
import { createInstruction, deleteInstruction, shareInstructionPublic } from '../services/instructionsService'
import InstructionBlocksEditor from '../components/instructions/InstructionBlocksEditor'
import { ErrorCard, LoadingCard } from '../components/LoadState'
import AdminPage from '../shell/AdminPage'
import SubBar from '../shell/SubBar'
import { useConfirm } from '../shell/ConfirmContext'
import { useShell } from '../shell/ShellContext'
import { useToast } from '../shell/ToastContext'
import styles from './InstructionDetailPage.module.css'

/** The version on screen: the latest from the list, or an older one from its history. */
interface ShownVersion {
    version: number
    name: string
    instruction: string
    blocks: InstructionBlock[]
    /** Each part block's part as the account sees it, by part id. */
    parts: Record<string, InstructionPart>
}

function shownOf(instruction: InstructionResponse): ShownVersion {
    return {
        version: instruction.version,
        name: instruction.name ?? '',
        instruction: instruction.instruction,
        blocks: blocksOf(instruction),
        parts: Object.fromEntries((instruction.parts ?? []).map((part) => [part.partId, part])),
    }
}

/**
 * One public instruction: its versions, the name and the text. An instruction that places parts
 * is edited block by block, each part a read-only box; one without them in the library's
 * InstructionEditor, as before. Saving stores a new version and shares it with everyone; earlier
 * versions stay readable and keep working for agents pinned to them.
 */
export default function InstructionDetailPage() {
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const confirm = useConfirm()
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const { instructionId = '' } = useParams<{ instructionId: string }>()
    const isNew = instructionId === 'new'

    const [name, setName] = useState('')
    const [instruction, setInstruction] = useState('')
    const [blocks, setBlocks] = useState<InstructionBlock[]>([])
    const [saving, setSaving] = useState(false)
    const [selectedVersion, setSelectedVersion] = useState<number | null>(null)
    const instructionsQuery = useQuery({ ...queries.instructions(), enabled: !isNew })
    const historyQuery = useQuery({ ...queries.instructionHistory(instructionId), enabled: !isNew })

    const latest = useMemo(
        () => (isNew ? undefined : latestOwnedInstructions(instructionsQuery.data?.instructions).find((i) => i.id === instructionId)),
        [isNew, instructionsQuery.data, instructionId]
    )
    const versions = useMemo(
        () => historyQuery.data?.versions.map((v) => v.version) ?? (latest ? [latest.version] : []),
        [historyQuery.data, latest]
    )
    const older = selectedVersion !== null && selectedVersion !== latest?.version ? selectedVersion : null
    const olderQuery = useQuery({ ...queries.instructionVersion(instructionId, older ?? 0), enabled: !isNew && older !== null })

    const shown: ShownVersion | undefined = useMemo(() => {
        if (older === null) return latest && shownOf(latest)
        const detail = olderQuery.data
        if (!detail) return undefined
        const snapshot = detail.snapshot
        return {
            version: older,
            name: snapshot.name ?? '',
            instruction: snapshot.instruction ?? '',
            blocks: blocksOf(snapshot),
            parts: Object.fromEntries(
                Object.entries(snapshot.frozen ?? {}).map(([partId, frozen]) => [
                    partId,
                    { partId, name: frozen.name, version: null, renderedVersion: frozen.version, text: frozen.text } satisfies InstructionPart,
                ])
            ),
        }
    }, [older, latest, olderQuery.data])
    const withParts = !!shown && hasParts(shown.blocks)

    // Fill the fields from the version on screen when the route or that version changes
    const filledFrom = useRef<string | null>(null)
    useEffect(() => {
        if (isNew) {
            filledFrom.current = null
            setSelectedVersion(null)
            setName('')
            setInstruction('')
            setBlocks([])
            return
        }
        if (!shown) return
        const key = `${instructionId}:${shown.version}`
        if (filledFrom.current === key) return
        filledFrom.current = key
        setName(shown.name)
        setInstruction(shown.instruction)
        setBlocks(shown.blocks)
    }, [isNew, instructionId, shown])

    const dirty = isNew
        ? name.trim() !== '' || instruction.trim() !== ''
        : !!shown && (name !== shown.name || (withParts ? JSON.stringify(blocks) !== JSON.stringify(shown.blocks) : instruction !== shown.instruction))

    const discard = () => {
        setName(isNew ? '' : shown?.name ?? '')
        setInstruction(isNew ? '' : shown?.instruction ?? '')
        setBlocks(isNew ? [] : shown?.blocks ?? [])
    }

    const save = async () => {
        const text = instruction.trim()
        if (!withParts && !text) return
        setSaving(true)
        try {
            const saved = await createInstruction(
                withParts
                    ? { instructionName: name.trim() || undefined, existingInstructionId: instructionId, blocks }
                    : { instruction: text, instructionName: name.trim() || undefined, existingInstructionId: isNew ? undefined : instructionId }
            )
            await shareInstructionPublic(saved.id)
            setSelectedVersion(null)
            showToast(isNew ? 'Instruction saved and public' : `Saved version ${saved.version}`)
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queries.instructions().queryKey }),
                queryClient.invalidateQueries({ queryKey: queries.instructionHistory(saved.id).queryKey }),
            ])
            if (isNew || saved.id !== instructionId) navigate(`/instructions/${encodeURIComponent(saved.id)}`, { replace: true })
        } catch (e) {
            showError(e, 'Failed to save the instruction')
        } finally {
            setSaving(false)
        }
    }

    const remove = async () => {
        if (isNew) return
        const confirmed = await confirm({
            title: `Delete ${shown?.name || 'this instruction'}?`,
            message: 'The instruction and every version of it are deleted for everyone, including agents whose steps use it. This cannot be undone.',
            confirmWord: 'DELETE',
            confirmLabel: 'Delete instruction',
        })
        if (!confirmed) return
        setSaving(true)
        try {
            await deleteInstruction(instructionId)
            showToast('Instruction deleted')
            await queryClient.invalidateQueries({ queryKey: queries.instructions().queryKey })
            navigate('/instructions')
        } catch (e) {
            showError(e, 'Failed to delete the instruction')
            setSaving(false)
        }
    }

    const title = isNew ? 'New public instruction' : shown?.name || latest?.name || 'Public instruction'
    const versionBadge = shown && (shown.version === latest?.version ? `v${shown.version} · latest` : `v${shown.version} of ${versions.length}`)
    const saveLabel = isNew ? 'Save as public instruction' : 'Save new version'

    let body
    if (!isNew && instructionsQuery.isPending) {
        body = <LoadingCard label="Loading the instruction…" />
    } else if (!isNew && !instructionsQuery.data) {
        body = <ErrorCard title="The instruction could not be loaded" error={instructionsQuery.error} onRetry={() => void instructionsQuery.refetch()} />
    } else if (!isNew && !latest) {
        body = <ErrorCard title="This instruction is not one of yours" error={new Error('It may have been deleted, or it belongs to another account.')} />
    } else if (!isNew && !shown) {
        body = olderQuery.isError
            ? <ErrorCard title={`Version ${older} could not be loaded`} error={olderQuery.error} onRetry={() => void olderQuery.refetch()} />
            : <LoadingCard label={`Loading version ${older}…`} />
    } else if (withParts) {
        body = (
            <InstructionBlocksEditor
                name={name}
                onNameChange={setName}
                blocks={blocks}
                onBlocksChange={setBlocks}
                parts={shown?.parts ?? {}}
                versions={versions}
                selectedVersion={shown?.version}
                onSelectVersion={setSelectedVersion}
                saving={saving}
                canDelete={latest?.role === 'OWNER'}
                saveLabel={saveLabel}
                onSave={() => void save()}
                onDelete={() => void remove()}
            />
        )
    } else {
        body = (
            <div className={isPhone ? styles.phoneEditor : styles.editor}>
                <InstructionEditor
                    name={name}
                    onNameChange={setName}
                    instructionText={instruction}
                    onInstructionTextChange={setInstruction}
                    isNew={isNew}
                    isLoading={saving}
                    canDelete={latest?.role === 'OWNER'}
                    onSave={() => void save()}
                    onDelete={() => void remove()}
                    editorId="admin-instruction-editor"
                    versions={versions.map((version) => ({ version }))}
                    selectedVersion={shown?.version}
                    onSelectVersion={setSelectedVersion}
                    versionsLoading={!isNew && historyQuery.isPending}
                    versionsError={!isNew && historyQuery.isError}
                    icon={latest?.icon || undefined}
                    color={latest?.color || undefined}
                    category={latest?.category || undefined}
                    tags={latest?.tags || undefined}
                    labels={{
                        save: saveLabel,
                        delete: 'Delete instruction',
                        namePlaceholder: 'e.g. Marketing copy editor',
                    }}
                    data-testid="instruction-editor"
                />
            </div>
        )
    }

    return (
        <AdminPage
            title={title}
            subtitle={shown ? `Instructions · v${shown.version}` : 'Instructions'}
            crumbs={[{ label: title }]}
            width="full"
            subBar={(
                <SubBar
                    title="Instructions"
                    crumb={title}
                    badges={!isNew && shown ? (
                        <>
                            <StatusPill kind="ok">Public</StatusPill>
                            <StatusPill kind="locked" data-testid="instruction-version-badge">{versionBadge}</StatusPill>
                        </>
                    ) : undefined}
                    actions={dirty ? [
                        <PillButton key="discard" label="Discard changes" variant="secondary" size="sm" disabled={saving} onClick={discard} data-testid="instruction-discard" />,
                    ] : []}
                    data-testid="instruction-sub-bar"
                />
            )}
            data-testid="instruction-detail-page"
        >
            {body}
        </AdminPage>
    )
}
