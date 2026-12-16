import { useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Grid, GridCol, PillButton } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { ICONS } from '../constants/icons'
import { AgentResponse } from '../models/requestAgents.models'
import { createGraphAgent, deleteAgent } from '../services/requestAgentsService'
import { actionLabel, copyOf, createdByOf, generationNode, isActionMapped, parseConfig, withDefaultGraph } from '../lib/agents'
import { agentPath } from '../components/agents/agentPath'
import AgentTile, { ServedAction } from '../components/agents/AgentTile'
import { AgentActionsCard, AgentDetailsCard } from '../components/agents/AgentDock'
import AgentSettingsForm from '../components/agents/AgentSettingsForm'
import { EmptyCard, ErrorCard, LoadingCard } from '../components/LoadState'
import AdminPage from '../shell/AdminPage'
import SubBar from '../shell/SubBar'
import { useConfirm } from '../shell/ConfirmContext'
import { useShell } from '../shell/ShellContext'
import { useToast } from '../shell/ToastContext'

/** The editor route of an agent: the default graph has its own. */
export function editorPath(agent: AgentResponse, defaultGraphId: string | undefined): string {
    return agent.graphId === defaultGraphId ? '/default-agents/default-graph' : `/default-agents/agent/${encodeURIComponent(agent.graphId)}`
}

/** A tile's short facts: a one-step agent's output and model, else its round cap. */
function detailOf(agent: AgentResponse): string {
    const node = generationNode(agent)
    const config = node ? parseConfig(node.config) : null
    if (config) return `${config.output_format === 'json' ? 'JSON' : 'text'} · ${config.model_preference?.model || 'platform default'}`
    return `max ${agent.maxIterations} rounds`
}

interface FormState {
    /** The one-step agent whose settings are open; null for a new agent. */
    agent: AgentResponse | null
}

/**
 * The System agents as the web app's Agents page draws agents: a tile each, the selected one's
 * details and actions in the right dock, New agent in the sub-bar. Assigning agents to actions
 * happens on Default actions; editing their steps in the editor.
 */
export default function AgentsPage() {
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const confirm = useConfirm()
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const agentsQuery = useQuery(queries.agents())
    const mapQuery = useQuery(queries.requestAgentMap())
    const graphQuery = useQuery(queries.defaultGraph())
    const [selectedId, setSelectedId] = useState<string | null>(null)
    const [form, setForm] = useState<FormState | null>(null)
    const [busy, setBusy] = useState(false)

    const defaultGraphId = graphQuery.data?.graphId
    const agents = useMemo(() => withDefaultGraph(agentsQuery.data?.agents ?? [], graphQuery.data), [agentsQuery.data, graphQuery.data])
    const paths = useMemo(() => new Map(agents.map((agent) => [agent.graphId, agentPath(agent)])), [agents])
    const entries = useMemo(() => mapQuery.data?.entries ?? [], [mapQuery.data])
    const servedBy = (graphId: string): ServedAction[] =>
        entries
            .filter((entry) => entry.ddbEntry?.graphId === graphId)
            .map((entry) => ({ label: actionLabel(entry), on: isActionMapped(entry) }))
    const selected = agents.find((agent) => agent.graphId === selectedId) ?? agents[0] ?? null

    // Creating, editing, copying or deleting an agent changes the list and what the actions run
    const refresh = () => Promise.all([
        queryClient.invalidateQueries({ queryKey: queries.agents().queryKey }),
        queryClient.invalidateQueries({ queryKey: queries.requestAgentMap().queryKey }),
    ])

    const publishCopy = async (agent: AgentResponse) => {
        setBusy(true)
        try {
            const created = await createGraphAgent(copyOf(agent))
            showToast(`Published “${created.name}”. Edit it, or map it on Default actions.`)
            await refresh()
            setSelectedId(created.graphId)
        } catch (e) {
            showError(e, 'Publishing the copy failed')
        } finally {
            setBusy(false)
        }
    }

    const remove = async (agent: AgentResponse) => {
        const served = servedBy(agent.graphId)
        const confirmed = await confirm({
            title: `Delete agent “${agent.name}”?`,
            message: (
                <>
                    <p>The agent and its versions are deleted. This cannot be undone.</p>
                    {served.length > 0 && (
                        <p>It serves {served.map((action) => action.label).join(', ')}; those actions stop until they are mapped again.</p>
                    )}
                </>
            ),
            confirmWord: 'DELETE',
            confirmLabel: 'Delete agent',
        })
        if (!confirmed) return
        setBusy(true)
        try {
            await deleteAgent(agent.graphId)
            if (form?.agent?.graphId === agent.graphId) setForm(null)
            setSelectedId(null)
            showToast(`${agent.name} deleted`)
            await refresh()
        } catch (e) {
            showError(e, 'Failed to delete the agent')
        } finally {
            setBusy(false)
        }
    }

    const openForm = (agent: AgentResponse | null) => setForm({ agent })

    const loading = agentsQuery.isPending || mapQuery.isPending || graphQuery.isPending
    const failed = [agentsQuery, mapQuery, graphQuery].find((query) => query.isError && !query.data)

    const dock = !isPhone && !loading && !failed && selected ? (
        <>
            <AgentDetailsCard agent={selected} path={paths.get(selected.graphId)!} served={servedBy(selected.graphId)} createdBy={createdByOf(selected)} />
            <AgentActionsCard
                agent={selected}
                busy={busy}
                onOpen={() => navigate(editorPath(selected, defaultGraphId))}
                onEditSettings={generationNode(selected) ? () => openForm(selected) : undefined}
                onPublishCopy={() => void publishCopy(selected)}
                onDelete={selected.isDefault || selected.isSystem ? undefined : () => void remove(selected)}
            />
        </>
    ) : undefined

    const newAgent = (
        <PillButton label="New agent" icon={ICONS.PLUS} iconSize={12} size="sm" onClick={() => openForm(null)} data-testid="agents-new" />
    )

    let body
    if (loading) {
        body = <LoadingCard label="Loading agents…" />
    } else if (failed) {
        body = <ErrorCard title="The agents could not be loaded" error={failed.error} onRetry={() => void failed.refetch()} />
    } else {
        body = (
            <>
                {form && (
                    <AgentSettingsForm
                        key={form.agent?.graphId ?? 'new'}
                        agent={form.agent}
                        mapEntries={entries}
                        onCancel={() => setForm(null)}
                        onSaved={async (saved) => {
                            setForm(null)
                            await refresh()
                            setSelectedId(saved.graphId)
                        }}
                    />
                )}
                {agents.length === 0 ? (
                    <EmptyCard
                        title="No agents yet"
                        text="Make a one-step agent for an action, or publish the conversation default from its editor."
                        action={isPhone ? undefined : newAgent}
                    />
                ) : (
                    <Grid gap="lg" data-testid="agents-grid">
                        {agents.map((agent) => (
                            <GridCol key={agent.graphId} span={12} md={6} lg={4}>
                                <AgentTile
                                    agent={agent}
                                    path={paths.get(agent.graphId)!}
                                    served={servedBy(agent.graphId)}
                                    createdBy={createdByOf(agent)}
                                    detail={detailOf(agent)}
                                    selected={agent.graphId === selected?.graphId}
                                    collapsed={isPhone && agent.graphId !== selected?.graphId}
                                    onSelect={() => setSelectedId(agent.graphId)}
                                />
                            </GridCol>
                        ))}
                    </Grid>
                )}
            </>
        )
    }

    return (
        <AdminPage
            title="Agents"
            subtitle={agentsQuery.data ? `${agents.length} System agents` : undefined}
            width="wide"
            legacy={false}
            subBar={<SubBar title="Agents" crumb="System agents" count={agentsQuery.data ? agents.length : undefined} actions={[newAgent]} data-testid="agents-sub-bar" />}
            dock={dock}
            data-testid="agents-page"
        >
            {body}
        </AdminPage>
    )
}
