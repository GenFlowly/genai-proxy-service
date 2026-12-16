import { useMemo } from 'react'
import { useAuth0 } from '@auth0/auth0-react'
import { useNavigate } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Grid, GridCol, InstructionTile } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { InstructionResponse } from '../models/instructions.models'
import AdminPage from '../shell/AdminPage'

export default function InstructionsPage() {
    const { user } = useAuth0()
    const navigate = useNavigate()
    const { data, isPending } = useQuery(queries.instructions())

    // Latest version of each instruction this account owns
    const ownInstructions = useMemo(() => {
        const latest = new Map<string, InstructionResponse>()
        ;(data?.instructions ?? [])
            .filter((i) => i.role === 'OWNER')
            .forEach((i) => {
                const existing = latest.get(i.id)
                if (!existing || i.version > existing.version) latest.set(i.id, i)
            })
        return Array.from(latest.values())
    }, [data])

    return (
        <AdminPage
            title="Instructions"
            subtitle={data ? `${ownInstructions.length} public` : undefined}
            width="wide"
            data-testid="instructions-page"
        >
            <section>
                <div className="page-title-row" style={{ justifyContent: 'flex-end', marginBottom: '1rem' }}>
                    <button className="primary" onClick={() => navigate('/instructions/new')}>
                        + New instruction
                    </button>
                </div>

                {isPending ? (
                    <p className="page-description">Loading…</p>
                ) : !data ? (
                    <p className="page-description">The instructions could not be loaded.</p>
                ) : ownInstructions.length === 0 ? (
                    <p className="page-description">No instructions yet. Create one to get started.</p>
                ) : (
                    <Grid data-testid="instructions-grid">
                        {ownInstructions.map((instruction) => (
                            <GridCol key={instruction.id} span={12} md={6} lg={4}>
                                <InstructionTile
                                    title={instruction.name || 'Untitled instruction'}
                                    detail={instruction.instruction}
                                    icon={instruction.icon || undefined}
                                    color={instruction.color || undefined}
                                    tags={instruction.tags || undefined}
                                    version={instruction.version}
                                    owner={user?.name ? { name: user.name, avatarUrl: user.picture } : undefined}
                                    onClick={() => navigate(`/instructions/${instruction.id}`)}
                                    data-testid={`instruction-tile-${instruction.id}`}
                                />
                            </GridCol>
                        ))}
                    </Grid>
                )}
            </section>
        </AdminPage>
    )
}
