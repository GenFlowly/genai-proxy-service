import { useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { AgentEditor } from '@genflowly/component-library'
import type { AgentGraph, AgentSpecApi, SpecFormat } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { DefaultGraphResponse } from '../models/defaultGraph.models'
import { publishDefaultGraph, updateAgentGraph, updateDefaultGraph } from '../services/defaultGraphService'
import { checkAgentSpec, downloadSpec, exportAgentSpec, importAgentSpec, renderAgentSpec } from '../services/agentSpecService'
import {
    CONDITION_OPTIONS,
    diffGraphUpdate,
    makeGetModelsForVendor,
    makeGraphVendors,
    toEditorGraph,
    toInstructionOptions,
} from '../lib/agentGraph'
import { actionLabel, agentCategory, categoryLabel, categoryOptions, createdByOf, isActionMapped } from '../lib/agents'
import { useVendorDisplayNames } from '../lib/vendorNames'
import { agentPath } from '../components/agents/agentPath'
import { AgentDetailsCard } from '../components/agents/AgentDock'
import { ErrorCard, LoadingCard } from '../components/LoadState'
import AdminPage from '../shell/AdminPage'
import DesktopOnly from '../shell/DesktopOnly'
import { errorToastText, useToast } from '../shell/ToastContext'
import styles from './AgentEditorPage.module.css'

/** The editor's file name decides the format; anything else is left to the server to sniff. */
function formatOf(file: File): SpecFormat | undefined {
    if (/\.json$/i.test(file.name)) return 'json'
    if (/\.ya?ml$/i.test(file.name)) return 'yaml'
    return undefined
}

interface AgentEditorPageProps {
    /** 'default': the conversation default (published on first save); 'agent': the agent in the URL. */
    kind: 'default' | 'agent'
}

/**
 * One agent in the library's AgentEditor (Steps, Graph and Code views), as the web app edits its
 * agents. Admins edit System agents in place: a save is a partial update of what changed, and
 * every chat and action running the agent picks it up within a minute.
 */
export function AgentEditorPage({ kind }: AgentEditorPageProps) {
    const { graphId = '' } = useParams<{ graphId: string }>()
    const isDefault = kind === 'default'
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { showToast, showError } = useToast()
    const defaultQuery = useQuery({ ...queries.defaultGraph(), enabled: isDefault })
    const agentQuery = useQuery({ ...queries.agentGraph(graphId), enabled: !isDefault })
    const instructionsQuery = useQuery(queries.instructions())
    // A category picked in the editor, saved on its own: Save only sees the steps
    const [category, setCategory] = useState<string | undefined>(undefined)
    const [saving, setSaving] = useState(false)
    const [errorMessage, setErrorMessage] = useState<string | null>(null)
    const getModelsForVendor = useMemo(() => makeGetModelsForVendor(queryClient), [queryClient])
    const vendorDisplayName = useVendorDisplayNames()
    const vendors = useMemo(() => makeGraphVendors(vendorDisplayName), [vendorDisplayName])
    const instructions = useMemo(() => toInstructionOptions(instructionsQuery.data?.instructions ?? []), [instructionsQuery.data])

    const query = isDefault ? defaultQuery : agentQuery
    const graph: DefaultGraphResponse | null = (isDefault ? defaultQuery.data : agentQuery.data) ?? null
    const graphKey = isDefault ? queries.defaultGraph().queryKey : queries.agentGraph(graphId).queryKey
    // The editor starts over whenever this object changes, so it changes only with a new stored graph
    const editorGraph = useMemo<AgentGraph | null>(() => (graph ? toEditorGraph(graph) : null), [graph])
    const shownCategory = category ?? (graph ? agentCategory(graph) : 'CONVERSATION')
    // A saved Coding agent step locks the category on Code: the server keeps such an agent there
    const shownCategoryOptions = useMemo(() => categoryOptions(graph), [graph])

    const specApi = useMemo<AgentSpecApi>(() => ({
        render: (edited, editedCategory, format) => renderAgentSpec(edited, editedCategory, format),
        check: (spec, format, stepIds) => checkAgentSpec(spec, format, stepIds),
        exportFile: graph
            ? (format) => {
                exportAgentSpec(graph.graphId, format)
                    .then((text) => downloadSpec(text, graph.name, format))
                    .catch((e) => showError(e, 'Exporting the agent failed'))
            }
            : undefined,
        importFile: async (file) => {
            try {
                const agent = await importAgentSpec(await file.text(), formatOf(file))
                await queryClient.invalidateQueries({ queryKey: queries.agents().queryKey })
                showToast(`Imported “${agent.name}”`)
                navigate(`/default-agents/agent/${encodeURIComponent(agent.graphId)}`)
            } catch (e) {
                return { issues: [{ message: errorToastText(e) }] }
            }
        },
    }), [graph, navigate, queryClient, showError, showToast])

    const afterSave = async (saved: DefaultGraphResponse | null, message: string) => {
        if (saved) queryClient.setQueryData(graphKey, saved)
        setCategory(undefined)
        showToast(message)
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: queries.agents().queryKey }),
            isDefault ? queryClient.invalidateQueries({ queryKey: queries.defaultGraph().queryKey }) : Promise.resolve(),
        ])
    }

    const handleSave = async (edited: AgentGraph) => {
        setSaving(true)
        setErrorMessage(null)
        try {
            if (!graph) {
                await publishDefaultGraph({
                    name: edited.name,
                    maxIterations: edited.maxIterations,
                    entryPoint: edited.entryPoint,
                    edges: edited.edges,
                    layout: edited.layout,
                    nodes: edited.nodes.map(({ nodeId, nodeType, name, config }) => ({ tempId: nodeId, nodeType, name, config })),
                })
                await afterSave(null, 'Conversation default published. Chats run it within a minute.')
                return
            }
            const payload = diffGraphUpdate(graph, edited)
            if (Object.keys(payload).length === 0) {
                showToast('Nothing to save')
                return
            }
            const saved = isDefault ? await updateDefaultGraph(payload) : await updateAgentGraph(graphId, payload)
            await afterSave(saved, `${saved.name} saved. What runs it picks the change up within a minute.`)
        } catch (e) {
            setErrorMessage(errorToastText(e, 'Saving the agent failed'))
            showError(e, 'Saving the agent failed')
        } finally {
            setSaving(false)
        }
    }

    const changeCategory = async (value: string) => {
        const previous = category
        setCategory(value)
        try {
            await updateAgentGraph(graphId, { category: value })
            showToast(`Category set to ${categoryLabel(value)}`)
            await queryClient.invalidateQueries({ queryKey: queries.agents().queryKey })
        } catch (e) {
            setCategory(previous)
            showError(e, 'Changing the category failed')
        }
    }

    const title = graph?.name ?? (isDefault ? 'Conversation default' : graphId)

    let body
    if (query.isPending) {
        body = <LoadingCard label="Loading the agent…" />
    } else if (query.isError && !graph) {
        body = <ErrorCard title={`The agent ${isDefault ? '' : `${graphId} `}could not be loaded`} error={query.error} onRetry={() => void query.refetch()} />
    } else {
        body = (
            <AgentEditor
                graph={editorGraph}
                breadcrumbs={[{ label: 'Agents', onClick: () => navigate('/default-agents') }]}
                category={isDefault ? undefined : shownCategory}
                categoryOptions={isDefault ? undefined : shownCategoryOptions}
                onCategoryChange={(value) => void changeCategory(value)}
                instructions={instructions}
                conditionOptions={CONDITION_OPTIONS}
                vendors={vendors}
                getModelsForVendor={getModelsForVendor}
                saving={saving}
                errorMessage={errorMessage}
                onSave={(edited) => void handleSave(edited)}
                specApi={specApi}
                instructionEditHref={(instructionId) => `/instructions/${encodeURIComponent(instructionId)}`}
                banner={graph?.isSystem || isDefault ? (
                    <div className={styles.banner} role="note" data-testid="agent-editor-system-note">
                        {graph
                            ? 'A System agent, edited in place: every chat and action that runs it picks up a save within a minute.'
                            : 'No conversation default is published yet. The first save publishes this agent for every chat without a default of its own.'}
                    </div>
                ) : undefined}
                data-testid="agent-editor"
            />
        )
    }

    return (
        <AdminPage title={title} crumbs={[{ label: title }]} width="full" data-testid="agent-editor-page">
            {body}
        </AdminPage>
    )
}

/** On a phone: the agent's details under the notice, from the list the Agents page reads. */
function PhoneAgentDetails({ kind }: AgentEditorPageProps) {
    const { graphId = '' } = useParams<{ graphId: string }>()
    const agentsQuery = useQuery(queries.agents())
    const mapQuery = useQuery(queries.requestAgentMap())
    const agents = agentsQuery.data?.agents ?? []
    const agent = kind === 'default'
        ? agents.find((candidate) => candidate.isSystem && candidate.isDefault)
        : agents.find((candidate) => candidate.graphId === graphId)
    if (!agent) return null
    const served = (mapQuery.data?.entries ?? [])
        .filter((entry) => entry.ddbEntry?.graphId === agent.graphId)
        .map((entry) => ({ label: actionLabel(entry), on: isActionMapped(entry) }))
    return <AgentDetailsCard agent={agent} path={agentPath(agent)} served={served} createdBy={createdByOf(agent)} />
}

/** The editor on a desktop; on a phone "Desktop screen needed" with the agent's details. */
export default function AgentEditorRoute({ kind }: AgentEditorPageProps) {
    return (
        <DesktopOnly title="Agent" subject="Agents" aside={<PhoneAgentDetails kind={kind} />}>
            <AgentEditorPage kind={kind} />
        </DesktopOnly>
    )
}
