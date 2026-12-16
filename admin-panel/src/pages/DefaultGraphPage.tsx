import { useMemo, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AgentGraph, GraphEditor } from '@genflowly/component-library'
import { queries } from '../api/queries'
import {
    publishDefaultGraph,
    updateDefaultGraph,
} from '../services/defaultGraphService'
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

/**
 * The System default graph on the visual editor. Unpublished: a blank canvas
 * whose first save publishes the graph. Published: edits are diffed into a
 * partial PUT.
 */
export default function DefaultGraphPage() {
    const queryClient = useQueryClient()
    const { showToast, showError } = useToast()
    // The graph and the instruction options load side by side
    const graphQuery = useQuery(queries.defaultGraph())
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

    // Memoized: the editor re-initializes (dropping unsaved work) whenever the
    // graph prop reference changes.
    const editorGraph: AgentGraph | null = useMemo(
        () => (graph ? toEditorGraph(graph) : null),
        [graph]
    )

    const handleSave = async (edited: AgentGraph) => {
        setSaving(true)
        try {
            if (graph) {
                const payload = diffGraphUpdate(graph, edited)
                if (Object.keys(payload).length > 0) {
                    queryClient.setQueryData(queries.defaultGraph().queryKey, await updateDefaultGraph(payload))
                    showToast('Default graph saved')
                }
            } else {
                await publishDefaultGraph({
                    name: edited.name,
                    maxIterations: edited.maxIterations,
                    entryPoint: edited.entryPoint,
                    edges: edited.edges,
                    layout: edited.layout,
                    nodes: edited.nodes.map((node) => ({
                        tempId: node.nodeId,
                        nodeType: node.nodeType,
                        name: node.name,
                        config: node.config,
                    })),
                })
                showToast('Default graph published')
                await queryClient.invalidateQueries({ queryKey: queries.defaultGraph().queryKey })
            }
        } catch (e) {
            showError(e, 'Saving the default graph failed')
        } finally {
            setSaving(false)
        }
    }

    const title = graph?.name ?? 'Default graph'

    return (
        <AdminPage title={title} crumbs={[{ label: title }]} width="full" data-testid="default-graph-page">
            {graphQuery.isPending ? (
                <p className="page-description">Loading default graph…</p>
            ) : graphQuery.isError ? (
                <p className="page-description">The default graph could not be loaded.</p>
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
