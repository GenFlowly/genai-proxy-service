import { useMemo, useState } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Grid, GridCol, InstructionTile, MenuSearchField, PillButton, SettingsCard } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { ICONS } from '../constants/icons'
import { latestOwnedInstructions, partCount } from '../lib/instructions'
import { InstructionResponse } from '../models/instructions.models'
import { deleteInstruction } from '../services/instructionsService'
import { EmptyCard, ErrorCard, LoadingCard } from '../components/LoadState'
import AdminPage from '../shell/AdminPage'
import SubBar from '../shell/SubBar'
import { useConfirm } from '../shell/ConfirmContext'
import { useShell } from '../shell/ShellContext'
import { useToast } from '../shell/ToastContext'
import styles from './InstructionsPage.module.css'

const editorPath = (instructionId: string) => `/instructions/${encodeURIComponent(instructionId)}`

/** "2 parts" on the tile of an instruction that places parts. */
function partsTag(instruction: InstructionResponse): string[] {
    const count = partCount(instruction)
    return count === 0 ? [] : [count === 1 ? '1 part' : `${count} parts`]
}

function matches(instruction: InstructionResponse, query: string): boolean {
    const q = query.trim().toLowerCase()
    if (!q) return true
    return [instruction.name, instruction.instruction, instruction.category ?? '', ...(instruction.tags ?? [])]
        .some((text) => text.toLowerCase().includes(q))
}

/**
 * The public instructions this admin account publishes, as the web app's instruction tiles, with
 * the selected one's details and actions in the right dock. Every instruction saved here is
 * shared with everyone; agents and actions name them in their steps.
 */
export default function InstructionsPage() {
    const { user } = useAuth0()
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const confirm = useConfirm()
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const instructionsQuery = useQuery(queries.instructions())
    const [query, setQuery] = useState('')
    const [selectedId, setSelectedId] = useState<string | null>(null)
    const [deleting, setDeleting] = useState(false)

    const instructions = useMemo(
        () => latestOwnedInstructions(instructionsQuery.data?.instructions).sort((a, b) => a.name.localeCompare(b.name)),
        [instructionsQuery.data]
    )
    const shown = instructions.filter((instruction) => matches(instruction, query))
    const selected = shown.find((instruction) => instruction.id === selectedId) ?? shown[0] ?? null
    const owner = user?.name ? { name: user.name, avatarUrl: user.picture } : undefined

    const remove = async (instruction: InstructionResponse) => {
        const confirmed = await confirm({
            title: `Delete ${instruction.name || 'this instruction'}?`,
            message: 'The instruction and every version of it are deleted for everyone, including agents whose steps use it. This cannot be undone.',
            confirmWord: 'DELETE',
            confirmLabel: 'Delete instruction',
        })
        if (!confirmed) return
        setDeleting(true)
        try {
            await deleteInstruction(instruction.id)
            setSelectedId(null)
            showToast(`${instruction.name || 'Instruction'} deleted`)
            await queryClient.invalidateQueries({ queryKey: queries.instructions().queryKey })
        } catch (e) {
            showError(e, 'Failed to delete the instruction')
        } finally {
            setDeleting(false)
        }
    }

    const newInstruction = (
        <PillButton label="New instruction" icon={ICONS.PLUS} iconSize={12} size="sm" onClick={() => navigate('/instructions/new')} data-testid="instructions-new" />
    )
    const search = (
        <div className={styles.search}>
            <MenuSearchField
                value={query}
                onChange={setQuery}
                placeholder="Search instructions"
                clearLabel="Clear search"
                variant="sidebar"
                data-testid="instructions-search"
            />
        </div>
    )

    const loaded = !!instructionsQuery.data
    const dock = !isPhone && loaded && selected ? (
        <>
            <SettingsCard title="Details" icon={ICONS.INFO} data-testid="instruction-details">
                <dl className={styles.kv}>
                    <dt>Name</dt><dd>{selected.name || 'Untitled instruction'}</dd>
                    <dt>Visibility</dt><dd>Public</dd>
                    <dt>Version</dt><dd>v{selected.version} · {selected.version} saved</dd>
                    {partCount(selected) > 0 && (<><dt>Parts</dt><dd>{partCount(selected)}</dd></>)}
                    {selected.category && (<><dt>Category</dt><dd>{selected.category}</dd></>)}
                    {selected.tags && selected.tags.length > 0 && (<><dt>Tags</dt><dd>{selected.tags.join(', ')}</dd></>)}
                    <dt>ID</dt><dd className={styles.mono}>{selected.id}</dd>
                </dl>
            </SettingsCard>
            <SettingsCard title="Actions" icon={ICONS.STEPS} data-testid="instruction-actions">
                <div className={styles.buttons}>
                    <PillButton label="Open in editor" size="sm" className={styles.block} onClick={() => navigate(editorPath(selected.id))} data-testid="instruction-open-editor" />
                    <PillButton
                        label="Delete"
                        icon={ICONS.TRASH}
                        iconSize={12}
                        variant="danger"
                        size="sm"
                        className={styles.block}
                        disabled={deleting}
                        onClick={() => void remove(selected)}
                        data-testid="instruction-delete"
                    />
                </div>
            </SettingsCard>
        </>
    ) : undefined

    let body
    if (instructionsQuery.isPending) {
        body = <LoadingCard label="Loading instructions…" />
    } else if (!loaded) {
        body = <ErrorCard title="The instructions could not be loaded" error={instructionsQuery.error} onRetry={() => void instructionsQuery.refetch()} />
    } else if (instructions.length === 0) {
        body = (
            <EmptyCard
                title="No public instructions yet"
                text="Instructions saved here are public: every account can use them, and agents name them in their steps."
                action={isPhone ? undefined : newInstruction}
            />
        )
    } else if (shown.length === 0) {
        body = <EmptyCard title={`No instructions match “${query.trim()}”`} />
    } else {
        body = (
            <Grid gap="lg" data-testid="instructions-grid">
                {shown.map((instruction) => {
                    const isSelected = !isPhone && instruction.id === selected?.id
                    return (
                        <GridCol key={instruction.id} span={12} md={6} lg={4}>
                            <div
                                className={`${styles.tile} ${isSelected ? styles.selected : ''}`}
                                data-selected={isSelected}
                                data-testid={`instruction-tile-wrap-${instruction.id}`}
                            >
                                <InstructionTile
                                    title={instruction.name || 'Untitled instruction'}
                                    detail={instruction.instruction}
                                    icon={instruction.icon || undefined}
                                    color={instruction.color || undefined}
                                    tags={['Public', ...partsTag(instruction), ...(instruction.tags ?? [])]}
                                    version={instruction.version}
                                    owner={owner}
                                    onClick={() => (isPhone ? navigate(editorPath(instruction.id)) : setSelectedId(instruction.id))}
                                    data-testid={`instruction-tile-${instruction.id}`}
                                />
                            </div>
                        </GridCol>
                    )
                })}
            </Grid>
        )
    }

    return (
        <AdminPage
            title="Instructions"
            subtitle={loaded ? `${instructions.length} public` : undefined}
            width="wide"
            subBar={(
                <SubBar
                    title="Instructions"
                    crumb="Public instructions"
                    count={loaded ? instructions.length : undefined}
                    actions={[search, newInstruction]}
                    data-testid="instructions-sub-bar"
                />
            )}
            dock={dock}
            data-testid="instructions-page"
        >
            {body}
        </AdminPage>
    )
}
