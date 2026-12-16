import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { InstructionEditor } from '@genflowly/component-library'
import { queries } from '../api/queries'
import {
    createInstruction,
    deleteInstruction,
    shareInstructionPublic,
} from '../services/instructionsService'
import AdminPage from '../shell/AdminPage'
import { useConfirm } from '../shell/ConfirmContext'
import { useToast } from '../shell/ToastContext'

export default function InstructionDetailPage() {
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const confirm = useConfirm()
    const { showToast, showError } = useToast()
    const { instructionId } = useParams<{ instructionId: string }>()
    const isNew = instructionId === 'new'

    const [name, setName] = useState('')
    const [instruction, setInstruction] = useState('')
    const [saving, setSaving] = useState(false)
    const [selectedVersion, setSelectedVersion] = useState<number | null>(null)
    const instructionsQuery = useQuery({ ...queries.instructions(), enabled: !isNew })

    // Version history of the loaded instruction, newest first
    const versions = useMemo(() => {
        if (isNew || !instructionsQuery.data) return []
        return instructionsQuery.data.instructions
            .filter((i) => i.id === instructionId)
            .sort((a, b) => b.version - a.version)
    }, [isNew, instructionsQuery.data, instructionId])
    const latest = versions[0]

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

    const currentVersion =
        (selectedVersion !== null
            ? versions.find((v) => v.version === selectedVersion)
            : undefined) ?? latest

    const handleSelectVersion = (version: number) => {
        const match = versions.find((v) => v.version === version)
        if (!match) return
        setSelectedVersion(version)
        setName(match.name ?? '')
        setInstruction(match.instruction)
    }

    const handleSave = async () => {
        const trimmed = instruction.trim()
        if (!trimmed) {
            showToast('Instruction text is required')
            return
        }
        setSaving(true)
        try {
            const response = await createInstruction({
                instruction: trimmed,
                instructionName: name.trim() || undefined,
                existingInstructionId: isNew ? undefined : instructionId,
            })
            // Public by default: share the new instruction with "PUBLIC"
            await shareInstructionPublic(response.id)
            setSelectedVersion(null)
            showToast(isNew ? 'Instruction saved' : `Saved version ${response.version}`)
            await queryClient.invalidateQueries({ queryKey: queries.instructions().queryKey })
            if (isNew || response.id !== instructionId) {
                navigate(`/instructions/${response.id}`, { replace: true })
            }
        } catch (e) {
            showError(e, 'Failed to save instruction')
        } finally {
            setSaving(false)
        }
    }

    const handleDelete = async () => {
        if (!instructionId || isNew) return
        const confirmed = await confirm({
            title: `Delete ${currentVersion?.name || 'this instruction'}?`,
            message: 'The instruction and all its versions are deleted. This cannot be undone.',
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
            showError(e, 'Failed to delete instruction')
            setSaving(false)
        }
    }

    const title = isNew ? 'New public instruction' : currentVersion?.name || 'Edit public instruction'

    return (
        <AdminPage
            title={title}
            subtitle={currentVersion ? `Instructions · v${currentVersion.version}` : 'Instructions'}
            crumbs={[{ label: title }]}
            width="full"
            data-testid="instruction-detail-page"
        >
            <div className="instruction-editor-container">
                <InstructionEditor
                    name={name}
                    onNameChange={setName}
                    instructionText={instruction}
                    onInstructionTextChange={setInstruction}
                    isNew={isNew}
                    isLoading={saving}
                    canDelete={currentVersion?.role === 'OWNER'}
                    onSave={() => void handleSave()}
                    onDelete={() => void handleDelete()}
                    editorId="admin-instruction-editor"
                    versions={versions.map((v) => ({
                        version: v.version,
                        details: v.name || undefined,
                    }))}
                    selectedVersion={selectedVersion ?? versions[0]?.version}
                    onSelectVersion={handleSelectVersion}
                    versionsLoading={!isNew && instructionsQuery.isPending}
                    versionsError={!isNew && instructionsQuery.isError}
                    icon={currentVersion?.icon || undefined}
                    color={currentVersion?.color || undefined}
                    role={currentVersion?.role}
                    category={currentVersion?.category || undefined}
                    tags={currentVersion?.tags || undefined}
                    labels={{
                        save: isNew ? 'Save as public instruction' : 'Save new version',
                        namePlaceholder: 'e.g. Marketing copy editor',
                    }}
                />
            </div>
        </AdminPage>
    )
}
