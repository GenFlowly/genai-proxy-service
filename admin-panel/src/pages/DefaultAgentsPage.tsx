import React, { useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { Grid, GridCol } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { AgentResponse } from '../models/requestAgents.models'
import { deleteAgent } from '../services/requestAgentsService'
import { REQUEST_TYPE_LABELS, RequestType } from '../constants/requestTypes'
import AgentManager from '../components/AgentManager'
import { generationNode } from '../lib/agents'
import AdminPage from '../shell/AdminPage'
import { useConfirm } from '../shell/ConfirmContext'
import { useToast } from '../shell/ToastContext'

// ── Node type display helpers (mirrors the customer app's Agents page) ────────

const NODE_TYPE_META: Record<string, { icon: string; label: string; color: string }> = {
    QUERY_ANALYZER: { icon: '🔍', label: 'Query analyzer', color: '#4f86f7' },
    QUERY_REWRITER: { icon: '✏️', label: 'Query rewriter', color: '#7c5cfc' },
    RETRIEVAL: { icon: '📦', label: 'Retrieval', color: '#2ecc71' },
    RESULT_RANKER: { icon: '📊', label: 'Result ranker', color: '#f39c12' },
    RESPONSE_GENERATOR: { icon: '💬', label: 'Response generator', color: '#e74c3c' },
    RESPONSE_GENERATOR_WITH_REFLECTION: { icon: '🪞', label: 'Reflective generator', color: '#e67e22' },
    GENERATION: { icon: '💬', label: 'Generation', color: '#e74c3c' },
    WEB_SEARCH: { icon: '🌐', label: 'Web search', color: '#16a085' },
    TOOL_EXECUTOR: { icon: '🛠️', label: 'Tool executor', color: '#8e44ad' },
    REFLECTION: { icon: '🪞', label: 'Reflection', color: '#e67e22' },
}

function getNodeMeta(nodeType: string) {
    return NODE_TYPE_META[nodeType] ?? { icon: '⚙️', label: nodeType, color: '#6b7280' }
}

/** Display labels for the agent category stored on each graph. */
const CATEGORY_LABELS: Record<string, string> = {
    CONVERSATION: 'Conversation',
    MEMORY: 'Memory',
    TITLE_CREATOR: 'Title Creator',
    INSTRUCTIONS: 'Instructions',
}

/**
 * All System agents as cards (mirroring the customer app's Agents page):
 * name, node pipeline, badges for what each agent serves, edit/delete and a
 * New-agent form. Assigning agents to default actions happens on the Default
 * Actions Mapping page.
 */
export default function DefaultAgentsPage() {
    const queryClient = useQueryClient()
    const confirm = useConfirm()
    const { showToast, showError } = useToast()
    // The three reads go out together; the page waits for all of them
    const graphQuery = useQuery(queries.defaultGraph())
    const mapQuery = useQuery(queries.requestAgentMap())
    const agentsQuery = useQuery(queries.agents())
    const [formOpen, setFormOpen] = useState(false)
    const [editingAgent, setEditingAgent] = useState<AgentResponse | null>(null)

    const defaultGraph = graphQuery.data ?? null
    const mapStatuses = mapQuery.data?.entries ?? []
    const agents = agentsQuery.data?.agents ?? []

    // Creating, editing or deleting an agent changes the agents and what the actions map to
    const refresh = () => Promise.all([
        queryClient.invalidateQueries({ queryKey: queries.agents().queryKey }),
        queryClient.invalidateQueries({ queryKey: queries.requestAgentMap().queryKey }),
    ])

    /** Default-action labels this agent currently serves (via the map). */
    const servedActions = (graphId: string): string[] =>
        mapStatuses
            .filter((status) => status.ddbEntry?.graphId === graphId)
            .map(
                (status) =>
                    status.displayName ??
                    REQUEST_TYPE_LABELS[status.requestType as RequestType] ??
                    status.requestType
            )

    const startEdit = (agent: AgentResponse) => {
        setEditingAgent(agent)
        setFormOpen(true)
    }

    const closeForm = () => {
        setFormOpen(false)
        setEditingAgent(null)
    }

    const handleDelete = async (agent: AgentResponse) => {
        const mappedTo = servedActions(agent.graphId)
        const confirmed = await confirm({
            title: `Delete agent "${agent.name}"?`,
            message: (
                <>
                    <p>The agent {agent.graphId} is deleted. This cannot be undone.</p>
                    {mappedTo.length > 0 && (
                        <p>It currently serves {mappedTo.join(', ')}; those fall back to the bundled defaults.</p>
                    )}
                </>
            ),
            confirmWord: 'DELETE',
            confirmLabel: 'Delete agent',
        })
        if (!confirmed) return
        try {
            await deleteAgent(agent.graphId)
            if (editingAgent?.graphId === agent.graphId) closeForm()
            showToast(`Agent ${agent.graphId} deleted`)
            await refresh()
        } catch (e) {
            showError(e, 'Failed to delete agent')
        }
    }

    const loading = graphQuery.isPending || mapQuery.isPending || agentsQuery.isPending
    const loadFailed = !loading && (!agentsQuery.data || !mapQuery.data || graphQuery.isError)

    // The customer-chat default graph is an agent too — include it as a card
    // even when the agents endpoint doesn't return it.
    const defaultGraphId = defaultGraph?.graphId
    const cards: AgentResponse[] = [...agents]
    if (defaultGraph && !cards.some((agent) => agent.graphId === defaultGraphId)) {
        cards.unshift({
            graphId: defaultGraph.graphId,
            name: defaultGraph.name,
            isDefault: true,
            entryPoint: defaultGraph.entryPoint,
            maxIterations: defaultGraph.maxIterations,
            edges: defaultGraph.edges,
            nodes: defaultGraph.nodes.map((node) => ({
                nodeId: node.nodeId,
                nodeType: node.nodeType,
                name: node.name,
                config: node.config,
            })),
            createdAt: defaultGraph.createdAt,
            updatedAt: defaultGraph.updatedAt,
        })
    }

    return (
        <AdminPage
            title="Agents"
            subtitle={agentsQuery.data ? `${cards.length} System agents` : undefined}
            width="wide"
            data-testid="default-agents-page"
        >
            {loading ? (
                <p className="page-description">Loading agents…</p>
            ) : loadFailed ? (
                <p className="page-description">The agents could not be loaded.</p>
            ) : (
                <section>
                    <div className="agents-header">
                        <div>
                            <p className="agents-subtitle">
                                System-published agents. Assign them to actions on the{' '}
                                <Link to="/mappings">Default Actions Mapping</Link> page.
                            </p>
                        </div>
                        <span className="agent-card-actions">
                            <button
                                className="primary"
                                onClick={() => {
                                    setEditingAgent(null)
                                    setFormOpen((open) => !open || editingAgent !== null)
                                }}
                            >
                                ＋ New agent
                            </button>
                        </span>
                    </div>

                    {formOpen && (
                        <AgentManager
                            editingAgent={editingAgent}
                            mapEntries={mapStatuses}
                            onCancel={closeForm}
                            onChanged={async () => {
                                await refresh()
                            }}
                        />
                    )}

                    <Grid data-testid="agents-grid">
                        {cards.map((agent) => {
                            const isChatDefault = agent.graphId === defaultGraphId
                            const actions = servedActions(agent.graphId)
                            const editable = generationNode(agent) !== null
                            const editorTarget = isChatDefault
                                ? '/default-agents/default-graph'
                                : `/default-agents/agent/${agent.graphId}`
                            return (
                                <GridCol key={agent.graphId} span={12} md={6} lg={4}>
                                <div
                                    className={`agent-card ${isChatDefault ? 'is-default' : ''}`}
                                >
                                    <div className="agent-card-header">
                                        <div className="agent-card-title-row">
                                            <span className="agent-card-icon">🤖</span>
                                            <div>
                                                <h2 className="agent-card-name">{agent.name}</h2>
                                                <span className="agent-card-meta">
                                                    {agent.nodes.length} node(s) · max {agent.maxIterations}{' '}
                                                    iteration(s)
                                                </span>
                                            </div>
                                        </div>
                                        <div className="agent-card-actions">
                                            {isChatDefault && (
                                                <span className="agent-badge default">Conversation Default Agent</span>
                                            )}
                                            <span className="agent-badge">
                                                {CATEGORY_LABELS[agent.category ?? 'CONVERSATION'] ?? agent.category}
                                            </span>
                                            {actions.map((label) => (
                                                <span className="agent-badge action" key={label}>
                                                    {label}
                                                </span>
                                            ))}
                                            {!isChatDefault && actions.length === 0 && (
                                                <span className="agent-badge">Unassigned</span>
                                            )}
                                        </div>
                                    </div>

                                    <div className="agent-pipeline">
                                        {agent.nodes.map((node, idx) => {
                                            const meta = getNodeMeta(node.nodeType)
                                            return (
                                                <React.Fragment key={node.nodeId}>
                                                    <div className="agent-pipeline-node">
                                                        <span
                                                            className="agent-node-icon"
                                                            style={{
                                                                background: `${meta.color}22`,
                                                                borderColor: `${meta.color}55`,
                                                            }}
                                                        >
                                                            {meta.icon}
                                                        </span>
                                                        <span className="agent-node-name">
                                                            {node.name || meta.label}
                                                        </span>
                                                        <span className="agent-node-type">{meta.label}</span>
                                                    </div>
                                                    {idx < agent.nodes.length - 1 && (
                                                        <div className="agent-pipeline-arrow">↓</div>
                                                    )}
                                                </React.Fragment>
                                            )
                                        })}
                                    </div>

                                    <div className="agent-card-footer">
                                        <Link to={editorTarget} className="back-link">
                                            Open in graph editor →
                                        </Link>
                                        <span className="agent-card-actions">
                                            {editable && (
                                                <button
                                                    className="agent-edit-btn"
                                                    onClick={() => startEdit(agent)}
                                                >
                                                    ✏️ Edit
                                                </button>
                                            )}
                                            {!isChatDefault && (
                                                <button
                                                    className="agent-edit-btn danger"
                                                    onClick={() => void handleDelete(agent)}
                                                >
                                                    Delete
                                                </button>
                                            )}
                                        </span>
                                    </div>
                                </div>
                                </GridCol>
                            )
                        })}
                    </Grid>

                    {!defaultGraph && (
                        <p className="agents-subtitle">
                            No customer-chat default graph published yet —{' '}
                            <Link to="/default-agents/default-graph">create it in the graph editor</Link>.
                        </p>
                    )}
                </section>
            )}
        </AdminPage>
    )
}
