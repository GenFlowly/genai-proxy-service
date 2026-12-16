import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { REQUEST_TYPE_LABELS, RequestType } from '../constants/requestTypes'
import { queries } from '../api/queries'
import {
    deleteRequestAgentMapEntry,
    putRequestAgentMapEntry,
} from '../services/requestAgentsService'
import { generationNode } from '../components/AgentManager'
import AdminPage from '../shell/AdminPage'
import { useConfirm } from '../shell/ConfirmContext'
import { useToast } from '../shell/ToastContext'

type MapRowState = {
    expanded: boolean
    graphId: string
    enabled: boolean
    busy: boolean
}

const emptyMapRow = (): MapRowState => ({
    expanded: false,
    graphId: '',
    enabled: true,
    busy: false,
})

/**
 * Every default action the app performs, and which agent serves it: the four
 * internal request types plus the customer-chat default agent. Agents are
 * created on the Default Agents page; this page only assigns them.
 */
export default function RequestAgentsPage() {
    const queryClient = useQueryClient()
    const confirm = useConfirm()
    const { showToast, showError } = useToast()
    // The three reads go out together; the page waits for all of them
    const mapQuery = useQuery(queries.requestAgentMap())
    const agentsQuery = useQuery(queries.agents())
    const graphQuery = useQuery(queries.defaultGraph())
    const mapEntries = mapQuery.data?.entries ?? []
    const agents = useMemo(
        () => (agentsQuery.data?.agents ?? []).filter((a) => generationNode(a) !== null),
        [agentsQuery.data]
    )
    const defaultGraph = graphQuery.data ?? null

    const [mapRows, setMapRows] = useState<Record<string, MapRowState>>(() =>
        Object.fromEntries(Object.values(RequestType).map((rt) => [rt, emptyMapRow()]))
    )
    // Base on emptyMapRow so request types the server added after this build
    // (not in the local RequestType enum) still get full row state.
    const updateMapRow = (rt: string, patch: Partial<MapRowState>) =>
        setMapRows((prev) => ({ ...prev, [rt]: { ...emptyMapRow(), ...prev[rt], ...patch } }))

    const refresh = () => queryClient.invalidateQueries({ queryKey: queries.requestAgentMap().queryKey })

    const handleSaveMapping = async (rt: string) => {
        const row = mapRows[rt]
        if (!row.graphId) {
            showToast('Pick an agent first')
            return
        }
        updateMapRow(rt, { busy: true })
        try {
            await putRequestAgentMapEntry(rt, {
                graphId: row.graphId,
                enabled: row.enabled,
            })
            updateMapRow(rt, { busy: false, expanded: false })
            showToast('Mapping saved — takes effect within ~1 minute on all instances')
            await refresh()
        } catch (e) {
            updateMapRow(rt, { busy: false })
            showError(e, 'Failed to save mapping')
        }
    }

    const handleDisableMapping = async (rt: string, label: string) => {
        const confirmed = await confirm({
            title: `Disable the ${label} mapping?`,
            message: 'The action stops running entirely until it is re-enabled or remapped — there is no fallback.',
            confirmWord: 'DISABLE',
            confirmLabel: 'Disable mapping',
        })
        if (!confirmed) return
        updateMapRow(rt, { busy: true })
        try {
            await deleteRequestAgentMapEntry(rt)
            updateMapRow(rt, { busy: false })
            showToast('Mapping disabled — the action is off until re-enabled')
            await refresh()
        } catch (e) {
            updateMapRow(rt, { busy: false })
            showError(e, 'Failed to disable mapping')
        }
    }

    const loading = mapQuery.isPending || agentsQuery.isPending || graphQuery.isPending
    const loadFailed = !loading && (!mapQuery.data || !agentsQuery.data || graphQuery.isError)
    const mappedCount = mapEntries.filter((entry) => entry.effectiveSource === 'DDB').length

    return (
        <AdminPage
            title="Default Actions Mapping"
            subtitle={mapQuery.data ? `Agents · ${mappedCount} of ${mapEntries.length} mapped` : undefined}
            data-testid="default-actions-page"
        >
            {loading ? (
                <p className="page-description">Loading request-agent map…</p>
            ) : loadFailed ? (
                <p className="page-description">The default actions could not be loaded.</p>
            ) : (
                <section className="mappings-page">
                    <div className="vendor-list">
                        {mapEntries.map((entry) => {
                            const rt = entry.requestType
                            const row = mapRows[rt] ?? emptyMapRow()
                            const mapped = entry.effectiveSource === 'DDB'
                            const disabled = !mapped && entry.ddbEntry?.enabled === false
                            const label = entry.displayName ?? REQUEST_TYPE_LABELS[rt as RequestType] ?? rt
                            return (
                                <div className="vendor-card" key={rt}>
                                    <div className="vendor-card-header">
                                        <h3>{label}</h3>
                                        <div className="header-pills">
                                            <span className={`status-pill ${mapped ? 'ok' : 'unset'}`}>
                                                {mapped ? 'Mapped (DDB)' : disabled ? 'Disabled — action off' : 'Unresolved — action off'}
                                            </span>
                                        </div>
                                    </div>

                                    <div className="map-summary">
                                        <span className="map-key">{agents.find((agent) => agent.graphId === entry.ddbEntry?.graphId)?.name ?? '—'}</span>
                                        {entry.ddbEntry && (
                                            <span className="map-details">
                                                → {entry.ddbEntry.graphId}
                                                {!entry.ddbEntry.enabled && ' (disabled)'}
                                                {entry.ddbEntry.updatedBy &&
                                                    ` · by ${entry.ddbEntry.updatedBy}`}
                                            </span>
                                        )}
                                    </div>

                                    <div className="vendor-card-body">
                                        <button
                                            disabled={row.busy}
                                            onClick={() =>
                                                updateMapRow(rt, {
                                                    expanded: !row.expanded,
                                                    graphId: row.graphId || entry.ddbEntry?.graphId || '',
                                                    enabled: entry.ddbEntry?.enabled ?? true,
                                                })
                                            }
                                        >
                                            {row.expanded ? 'Cancel' : mapped ? 'Remap…' : 'Map agent…'}
                                        </button>
                                        {entry.ddbEntry?.enabled && (
                                            <button
                                                className="danger"
                                                disabled={row.busy}
                                                onClick={() => void handleDisableMapping(rt, label)}
                                            >
                                                Disable mapping
                                            </button>
                                        )}
                                    </div>

                                    {row.expanded && (
                                        <div className="config-row">
                                            <label className="config-field grow">
                                                Agent
                                                <select
                                                    value={row.graphId}
                                                    disabled={row.busy}
                                                    onChange={(e) =>
                                                        updateMapRow(rt, { graphId: e.target.value })
                                                    }
                                                >
                                                    <option value="">Select an agent…</option>
                                                    {agents.map((agent) => (
                                                        <option key={agent.graphId} value={agent.graphId}>
                                                            {agent.name} ({agent.graphId})
                                                        </option>
                                                    ))}
                                                </select>
                                            </label>
                                            <label className="config-field checkbox">
                                                <input
                                                    type="checkbox"
                                                    checked={row.enabled}
                                                    disabled={row.busy}
                                                    onChange={(e) =>
                                                        updateMapRow(rt, { enabled: e.target.checked })
                                                    }
                                                />
                                                Enabled
                                            </label>
                                            <button
                                                className="primary"
                                                disabled={row.busy || !row.graphId}
                                                onClick={() => void handleSaveMapping(rt)}
                                            >
                                                {row.busy ? 'Saving…' : 'Save mapping'}
                                            </button>
                                        </div>
                                    )}

                                </div>
                            )
                        })}

                        <div className="vendor-card">
                            <div className="vendor-card-header">
                                <h3>Conversation Default Agent</h3>
                                <div className="header-pills">
                                    <span className={`status-pill ${defaultGraph ? 'ok' : 'unset'}`}>
                                        {defaultGraph ? 'Published' : 'Not published'}
                                    </span>
                                </div>
                            </div>
                            <div className="map-summary">
                                <span className="map-key">
                                    {defaultGraph?.name ?? 'No default graph published yet'}
                                </span>
                                {defaultGraph && (
                                    <span className="map-details">
                                        {defaultGraph.nodes.length} node(s) · serves every customer chat
                                        without an own default agent
                                    </span>
                                )}
                            </div>
                            <div className="vendor-card-body">
                                <Link to="/default-agents/default-graph" className="back-link">
                                    {defaultGraph ? 'Open in graph editor →' : 'Create in graph editor →'}
                                </Link>
                            </div>
                        </div>
                    </div>

                </section>
            )}
        </AdminPage>
    )
}
