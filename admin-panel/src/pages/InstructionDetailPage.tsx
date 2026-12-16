import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { InstructionEditor, PillButton, StatusPill } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { versionsOf } from '../lib/instructions'
import { createInstruction, deleteInstruction, shareInstructionPublic } from '../services/instructionsService'
import { ErrorCard, LoadingCard } from '../components/LoadState'
import AdminPage from '../shell/AdminPage'
import SubBar from '../shell/SubBar'
import { useConfirm } from '../shell/ConfirmContext'
import { useShell } from '../shell/ShellContext'
import { useToast } from '../shell/ToastContext'
import styles from './InstructionDetailPage.module.css'

/**
 * One public instruction in the library's InstructionEditor: its versions on the left (a
 * dropdown on a phone, where the board draws the editor editable), the name and the text. Saving
 * stores a new version and shares it with everyone; earlier versions stay readable and keep
 * working for agents pinned to them.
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
    const [saving, setSaving] = useState(false)
    const [selectedVersion, setSelectedVersion] = useState<number | null>(null)
    const instructionsQuery = useQuery({ ...queries.instructions(), enabled: !isNew })

    const versions = useMemo(
        () => (isNew ? [] : versionsOf(instructionsQuery.data?.instructions, instructionId)),
        [isNew, instructionsQuery.data, instructionId]
    )
    const latest = versions[0]
    const shown = (selectedVersion !== null ? versions.find((v) => v.version === selectedVersion) : undefined) ?? latest

    // Fill the fields from the latest version when the route or the stored latest changes
    const filledFrom = useRef<string | null>(null)
    useEffect(() => {
        if (isNew) {
            filledFrom.current = null
            setSelectedVersion(null)
            setName('')
            setInstruction('')
            return
        }
        if (!latest) return
        const key = `${latest.id}:${latest.version}`
        if (filledFrom.current === key) return
        filledFrom.current = key
        setSelectedVersion(null)
        setName(latest.name ?? '')
        setInstruction(latest.instruction)
    }, [isNew, latest])

    const dirty = isNew
        ? name.trim() !== '' || instruction.trim() !== ''
        : !!shown && (name !== (shown.name ?? '') || instruction !== shown.instruction)

    const showVersion = (version: number) => {
        const match = versions.find((v) => v.version === version)
        if (!match) return
        setSelectedVersion(version)
        setName(match.name ?? '')
        setInstruction(match.instruction)
    }

    const discard = () => {
        setName(isNew ? '' : shown?.name ?? '')
        setInstruction(isNew ? '' : shown?.instruction ?? '')
    }

    const save = async () => {
        const text = instruction.trim()
        if (!text) return
        setSaving(true)
        try {
            const saved = await createInstruction({
                instruction: text,
                instructionName: name.trim() || undefined,
                existingInstructionId: isNew ? undefined : instructionId,
            })
            await shareInstructionPublic(saved.id)
            setSelectedVersion(null)
            showToast(isNew ? 'Instruction saved and public' : `Saved version ${saved.version}`)
            await queryClient.invalidateQueries({ queryKey: queries.instructions().queryKey })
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

    const title = isNew ? 'New public instruction' : shown?.name || 'Public instruction'
    const versionBadge = shown && (shown.version === latest?.version ? `v${shown.version} · latest` : `v${shown.version} of ${versions.length}`)

    let body
    if (!isNew && instructionsQuery.isPending) {
        body = <LoadingCard label="Loading the instruction…" />
    } else if (!isNew && !instructionsQuery.data) {
        body = <ErrorCard title="The instruction could not be loaded" error={instructionsQuery.error} onRetry={() => void instructionsQuery.refetch()} />
    } else if (!isNew && !latest) {
        body = <ErrorCard title="This instruction is not one of yours" error={new Error('It may have been deleted, or it belongs to another account.')} />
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
                    canDelete={shown?.role === 'OWNER'}
                    onSave={() => void save()}
                    onDelete={() => void remove()}
                    editorId="admin-instruction-editor"
                    versions={versions.map((v) => ({ version: v.version, details: v.name || undefined }))}
                    selectedVersion={shown?.version}
                    onSelectVersion={showVersion}
                    versionsLoading={!isNew && instructionsQuery.isPending}
                    versionsError={!isNew && instructionsQuery.isError}
                    icon={shown?.icon || undefined}
                    color={shown?.color || undefined}
                    category={shown?.category || undefined}
                    tags={shown?.tags || undefined}
                    labels={{
                        save: isNew ? 'Save as public instruction' : 'Save new version',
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
            legacy={false}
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
