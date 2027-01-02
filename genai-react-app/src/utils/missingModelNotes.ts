import { CustomerRequestAgentStatus } from '../services/requestAgentsService'

/**
 * The steps of an agent that name a model its vendor no longer has, as its last background run found out, each with the
 * model that answers instead. A step that names another model by now has no note.
 */
export function missingModelNotes(
    statuses: readonly CustomerRequestAgentStatus[],
    graphId: string | undefined,
    nodes: readonly { nodeId: string; config: string }[],
): Record<string, string> {
    const missing = statuses.flatMap(({ entry }) => (entry?.missingModel && entry.graphId === graphId ? [entry.missingModel] : []))
    const notes: Record<string, string> = {}
    for (const node of missing.length > 0 ? nodes : []) {
        let named: { vendor?: string; model?: string } | undefined
        try {
            named = JSON.parse(node.config || '{}').model_preference
        } catch {
            // A step without a readable config names no model.
        }
        const gone = missing.find(m => m.model === named?.model && m.aiVendor === named?.vendor?.toUpperCase())
        if (gone) notes[node.nodeId] = gone.runsOn
    }
    return notes
}
