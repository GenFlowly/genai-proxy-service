import { useMemo, useState } from 'react'
import { useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AgentGraph, GraphEditor } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { updateAgentGraph } from '../services/defaultGraphService'
import {
    CONDITION_OPTIONS,
    diffGraphUpdate,
    toEditorGraph,
    toInstructionOptions,
    makeGraphVendors,
    makeGetModelsForVendor,
} from '../lib/agentGraph'
import { useVendorDisplayNames } from '../lib/vendorNames'
import AdminPage from '../shell/AdminPage'
import { useToast } from '../shell/ToastContext'

/** Visual editor for one admin-owned agent graph (request agents etc.). */
export default function AgentGraphEditorPage() {
    const { graphId = '' } = useParams<{ graphId: string }>()
    const queryClient = useQueryClient()
    const { showToast, showError } = useToast()
    // The graph and the instruction options load side by side
    const graphQuery = useQuery(queries.agentGraph(graphId))
    const instructionsQuery = useQuery(queries.instructions())
    const [saving, setSaving] = useState(false)
    const getModelsForVendor = useMemo(() => makeGetModelsForVendor(queryClient), [queryClient])
    const vendorDisplayName = useVendorDisplayNames()
    const graphVendors = useMemo(() => makeGraphVendors(vendorDisplayName), [vendorDisplayName])
    const graph = graphQuery.data ?? null
    // An instruction list that fails to load leaves the editor's list empty
    const instructionOptions = useMemo(
        () => toInstructionOptions(instructionsQuery.data?.instructions ?? []),
        [instructionsQuery.data]
    )

    const editorGraph: AgentGraph | null = useMemo(
        () => (graph ? toEditorGraph(graph) : null),
        [graph]
    )

    const handleSave = async (edited: AgentGraph) => {
        if (!graph || !graphId) return
        const payload = diffGraphUpdate(graph, edited)
        if (Object.keys(payload).length === 0) return
        setSaving(true)
        try {
            queryClient.setQueryData(queries.agentGraph(graphId).queryKey, await updateAgentGraph(graphId, payload))
            showToast('Agent saved')
            await queryClient.invalidateQueries({ queryKey: queries.agents().queryKey })
        } catch (e) {
            showError(e, 'Saving the agent failed')
        } finally {
            setSaving(false)
        }
    }

    const title = graph?.name ?? graphId

    return (
        <AdminPage title={title} crumbs={[{ label: title }]} width="full" data-testid="agent-graph-editor-page">
            {graphQuery.isPending ? (
                <p className="page-description">Loading agent…</p>
            ) : !editorGraph ? (
                <p className="page-description">The agent {graphId} could not be loaded.</p>
            ) : (
                <GraphEditor
                    graph={editorGraph}
                    nodeCatalog={[]}
                    instructions={instructionOptions}
                    conditionOptions={CONDITION_OPTIONS}
                    vendors={graphVendors}
                    getModelsForVendor={getModelsForVendor}
                    saving={saving}
                    onSave={(edited) => void handleSave(edited)}
                />
            )}
        </AdminPage>
    )
}
