import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
    AgentEditor,
    AgentTryIt,
    RunRequestDock,
    TextContainer,
    formatDuration,
    formatUsd,
    runRequestOf,
} from '@genflowly/component-library'
import type { AgentGraph, AgentSpecApi, CompareRun, HelperLibrary, OwnToolOption, ReadableKeys, SpecFormat } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { DefaultGraphResponse } from '../models/defaultGraph.models'
import { AgentSnapshot, AgentValidationResponse, SavedTestRun } from '../models/agentEditor.models'
import { getAgentGraph, getDefaultGraph, publishDefaultGraph } from '../services/defaultGraphService'
import { AgentRef, commitDraft } from '../services/agentVersionsService'
import { checkAgentDraft, getAgentValidation } from '../services/agentChecksService'
import { deleteHelper, saveHelper } from '../services/helpersService'
import { checkAgentSpec, downloadSpec, exportAgentSpec, importAgentSpec, renderAgentSpec } from '../services/agentSpecService'
import {
    CONDITION_OPTIONS,
    graphOfSnapshot,
    makeGetModelsForVendor,
    makeGraphVendors,
    pickedCategoryOf,
    snapshotOf,
    toEditorGraph,
    toInstructionOptions,
} from '../lib/agentGraph'
import { actionLabel, agentCategory, categoryOptions, createdByOf, editorPathOf, hasCodingAgentStep, isActionMapped } from '../lib/agents'
import { dateTime } from '../lib/format'
import { useVendorDisplayNames } from '../lib/vendorNames'
import { useDraftAutosave } from '../lib/useDraftAutosave'
import { AgentTestRun, useAgentTestRuns } from '../lib/useAgentTestRuns'
import { agentPath } from '../components/agents/agentPath'
import { AgentDetailsCard } from '../components/agents/AgentDock'
import TryItModelPicker, { useTryItModel, useTryItVendors } from '../components/agents/TryItModelPicker'
import { ErrorCard, LoadingCard } from '../components/LoadState'
import AdminPage from '../shell/AdminPage'
import DesktopOnly from '../shell/DesktopOnly'
import { errorToastText, useToast } from '../shell/ToastContext'
import styles from './AgentEditorPage.module.css'

/** How long the editor waits after an edit before checking the draft. */
const DRAFT_CHECK_DELAY_MS = 400

/** Before an agent has an id: nothing to read. */
const NO_AGENT: AgentRef = { graphId: '', system: true }

/** A System agent's steps can list built-in tools only. */
const NO_OWN_TOOLS: OwnToolOption[] = []

const RUN_ENDED: Record<string, string> = { done: 'Answered', stopped: 'Stopped', failed: 'Failed', running: 'Running' }

/** The editor's file name decides the format; anything else is left to the server to sniff. */
function formatOf(file: File): SpecFormat | undefined {
    if (/\.json$/i.test(file.name)) return 'json'
    if (/\.ya?ml$/i.test(file.name)) return 'yaml'
    return undefined
}

/** What ran a kept run: the admin's draft, else a committed version. */
const versionLabel = (saved: SavedTestRun) => (saved.draft ? `Draft from v${saved.version}` : `v${saved.version}`)

interface AgentEditorPageProps {
    /** 'default': the conversation default (published on first save); 'agent': the agent in the URL. */
    kind: 'default' | 'agent'
}

/**
 * One agent in the library's AgentEditor (Steps, Graph and Code views), as the web app edits its
 * agents: every edit saves to the admin's own draft a moment later, Commit (with a message) makes
 * the draft the next version, History lists the versions, and Try it runs the draft. A System
 * agent's draft, versions and helpers go through the admin API, and a commit is what every chat
 * and action that runs it picks up within a minute; the admin account's own agents go through its
 * own API.
 */
export function AgentEditorPage({ kind }: AgentEditorPageProps) {
    const { graphId: routeGraphId = '' } = useParams<{ graphId: string }>()
    const isDefault = kind === 'default'
    const navigate = useNavigate()
    const queryClient = useQueryClient()
    const { showToast, showError } = useToast()
    const defaultQuery = useQuery({ ...queries.defaultGraph(), enabled: isDefault })
    const agentQuery = useQuery({ ...queries.agentGraph(routeGraphId), enabled: !isDefault })
    const instructionsQuery = useQuery(queries.instructions())
    const query = isDefault ? defaultQuery : agentQuery
    const graph: DefaultGraphResponse | null = query.data ?? null
    const graphKey = isDefault ? queries.defaultGraph().queryKey : queries.agentGraph(routeGraphId).queryKey

    const agentId = graph?.graphId ?? null
    // An unpublished conversation default becomes a System agent
    const system = graph ? graph.isSystem : isDefault
    const agentRef = useMemo<AgentRef | null>(() => (agentId ? { graphId: agentId, system } : null), [agentId, system])
    const draftQuery = useQuery({ ...queries.agentDraft(agentRef ?? NO_AGENT), enabled: agentRef !== null })
    const helpersQuery = useQuery({ ...queries.helpers(system), enabled: !query.isPending })
    const catalogQuery = useQuery(queries.providerCatalog())
    // System has no tools of its own; the admin account's agents offer its tools
    const ownToolsQuery = useQuery({ ...queries.ownTools(), enabled: graph !== null && !graph.isSystem })

    const [saving, setSaving] = useState(false)
    const [committing, setCommitting] = useState(false)
    const [errorMessage, setErrorMessage] = useState<string | null>(null)
    const [readableKeys, setReadableKeys] = useState<ReadableKeys | undefined>(undefined)
    // The agent as edited so far, saved or not
    const [draft, setDraft] = useState<AgentGraph | null>(null)
    const [dirty, setDirty] = useState(false)
    // Read through a ref, so callbacks built on it keep their identity while the draft changes
    const dirtyRef = useRef(dirty)
    // The draft's category; null is the published agent's
    const [draftCategoryChoice, setDraftCategoryChoice] = useState<string | null>(null)

    const getModelsForVendor = useMemo(() => makeGetModelsForVendor(queryClient), [queryClient])
    const vendorDisplayName = useVendorDisplayNames()
    const vendors = useMemo(() => makeGraphVendors(vendorDisplayName), [vendorDisplayName])
    const instructions = useMemo(() => toInstructionOptions(instructionsQuery.data?.instructions ?? []), [instructionsQuery.data])

    // The editor starts over whenever this object changes, so it changes only with a new stored graph
    const editorGraph = useMemo<AgentGraph | null>(() => (graph ? toEditorGraph(graph) : null), [graph])
    const editorGraphRef = useRef(editorGraph)
    editorGraphRef.current = editorGraph
    // The server's draft as the editor opened on it; it changes only when it is read again or a commit ends it
    const draftState = draftQuery.data
    const openDraft = useMemo<AgentGraph | null>(() => {
        const base = editorGraphRef.current
        const snapshot = draftState?.draft && draftState.snapshot ? draftState.snapshot : null
        return snapshot && base ? graphOfSnapshot(snapshot, base) : null
    }, [draftState])
    // The version a saved draft started from; null when it's the published one
    const draftBase = openDraft ? draftState?.draft?.baseVersion ?? null : null
    const version = graph?.version ?? draftState?.publishedVersion ?? 1

    const publishedCategory = graph ? agentCategory(graph) : 'CONVERSATION'
    const pickedCategory = pickedCategoryOf(draftCategoryChoice, graph?.category)
    const hasCodingStep = hasCodingAgentStep(draft ?? openDraft ?? graph ?? { nodes: [] })
    const draftCategory = hasCodingStep ? 'CODE' : pickedCategory
    const categoryRef = useRef({ draft: draftCategory, published: publishedCategory, picked: pickedCategory })
    categoryRef.current = { draft: draftCategory, published: publishedCategory, picked: pickedCategory }
    // A saved Coding agent step locks the category on Code: the server keeps such an agent there
    const shownCategoryOptions = useMemo(
        () => categoryOptions(draft ?? openDraft ?? graph),
        [draft, openDraft, graph],
    )

    const autosave = useDraftAutosave<AgentSnapshot>({
        agent: agentRef,
        matchesPublished: () => !dirtyRef.current && categoryRef.current.draft === categoryRef.current.published,
    })
    const resetAutosave = autosave.reset

    // Each read of the server's draft (the editor opening, a commit ending it) is what autosave saves over
    useEffect(() => {
        if (!draftState) return
        const snapshot = draftState.draft && draftState.snapshot ? draftState.snapshot : null
        setDraftCategoryChoice(snapshot?.category && snapshot.category !== 'CODE' ? snapshot.category : null)
        resetAutosave({
            baseVersion: draftState.draft?.baseVersion ?? draftState.publishedVersion,
            rev: draftState.draft?.rev ?? null,
            snapshot: snapshot ?? undefined,
        })
    }, [draftState, resetAutosave])

    // Every edit saves to the draft a moment later
    const scheduleDraft = autosave.schedule
    useEffect(() => {
        if (agentRef && draft) scheduleDraft(snapshotOf(draft, draftCategory))
    }, [agentRef, draft, draftCategory, scheduleDraft])

    // Each step's values come from the server's check of the agent. The latest check wins, so a slow
    // one never replaces a newer one; a failed one leaves tags with names made from their keys.
    const checkSeq = useRef(0)
    const showCheck = useCallback(async (check: () => Promise<AgentValidationResponse>) => {
        const seq = ++checkSeq.current
        try {
            const result = await check()
            if (seq === checkSeq.current) setReadableKeys(result.readableKeys)
        } catch {
            if (seq === checkSeq.current) setReadableKeys(undefined)
        }
    }, [])
    // The saved agent's check; it follows every commit
    useEffect(() => {
        if (!agentId) return
        void showCheck(() => getAgentValidation(agentId))
    }, [agentId, graph, showCheck])
    // The draft's check, a moment after each edit: a new step lists what earlier steps write before a commit
    useEffect(() => {
        if (!draft) return
        const timer = setTimeout(() => void showCheck(() => checkAgentDraft(draft, draftCategory)), DRAFT_CHECK_DELAY_MS)
        return () => clearTimeout(timer)
    }, [draft, draftCategory, showCheck])

    // A page unload asks while an edit hasn't reached the server
    const hasUnsaved = useRef<() => boolean>(() => false)
    hasUnsaved.current = () => (agentRef ? autosave.unsaved() : dirtyRef.current)
    useEffect(() => {
        const handleBeforeUnload = (event: BeforeUnloadEvent) => {
            if (!hasUnsaved.current()) return
            event.preventDefault()
            event.returnValue = ''
        }
        window.addEventListener('beforeunload', handleBeforeUnload)
        return () => window.removeEventListener('beforeunload', handleBeforeUnload)
    }, [])

    // Leaving saves the edit still waiting first
    const flushDraft = autosave.flush
    const leave = useCallback((path: string) => {
        flushDraft().catch(() => undefined).finally(() => navigate(path))
    }, [flushDraft, navigate])

    // System helpers run on each customer's own key, so every provider is offered
    const helperLibrary = useMemo<HelperLibrary>(() => {
        const providers = catalogQuery.data?.providers ?? []
        const refreshHelpers = () => queryClient.invalidateQueries({ queryKey: ['helpers'] })
        return {
            helpers: helpersQuery.data ?? [],
            vendors: providers.map((provider) => ({ id: provider.id, label: provider.displayName, hasKey: true })),
            getModelsForVendor: async (vendor) => providers.find((provider) => provider.id === vendor)?.models.map((model) => model.name) ?? [],
            onSave: async (helper, helperId) => {
                const saved = await saveHelper(system, helper, helperId)
                await refreshHelpers()
                return saved
            },
            onDelete: async (helperId) => {
                const result = await deleteHelper(system, helperId)
                if (result.deleted) await refreshHelpers()
                return result
            },
        }
    }, [catalogQuery.data, helpersQuery.data, queryClient, system])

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

    // Try it runs the draft on the admin account, on the vendor and model picked above it
    const tryItVendors = useTryItVendors()
    const [tryItModel, setTryItModel] = useTryItModel(tryItVendors)
    const testRuns = useAgentTestRuns(agentId, tryItModel)
    const shownRun = testRuns.runs.find((run) => run.id === testRuns.shownRunId)
    const tryItRuns = useMemo(() => testRuns.runs.map((run) => (run.saved ? {
        ...run,
        detail: [versionLabel(run.saved), run.saved.model, run.saved.costUsd != null ? formatUsd(run.saved.costUsd) : null]
            .filter(Boolean).join(' · '),
        editedSince: run.saved.version !== version,
    } : run)), [testRuns.runs, version])
    const [compareIds, setCompareIds] = useState<[string, string] | null>(null)
    const startCompare = useCallback((ids: [string, string]) => {
        testRuns.showRun(null)
        setCompareIds(ids)
        testRuns.loadRuns(ids).catch((e) => setErrorMessage(errorToastText(e)))
    }, [testRuns])
    const compareRuns = compareIds?.map((id) => testRuns.runs.find((run) => run.id === id))
    const compare = compareRuns && compareRuns.every(Boolean) ? {
        runs: (compareRuns as AgentTestRun[]).map((run): CompareRun => {
            const saved = run.saved
            const tokens = (saved?.inputTokens ?? 0) + (saved?.outputTokens ?? 0)
            return {
                id: run.id,
                name: `Run ${run.number}`,
                status: run.status,
                statusText: RUN_ENDED[run.status] ?? run.status,
                when: dateTime(new Date(run.startedAt).toISOString()),
                facts: [
                    saved ? `${versionLabel(saved)} of the agent` : null,
                    saved?.model ?? null,
                    formatDuration(run.durationMs) || null,
                    tokens ? `${tokens.toLocaleString()} tokens` : null,
                    saved?.costUsd != null ? formatUsd(saved.costUsd) : null,
                ].filter((fact): fact is string => !!fact),
                question: run.question ?? '',
                run: {
                    events: run.events,
                    isLive: false,
                    answer: run.answer ? <TextContainer content={run.answer} variant="turn" /> : undefined,
                },
            }
        }) as [CompareRun, CompareRun],
        onClose: () => setCompareIds(null),
    } : null
    const deleteRun = useCallback((id: string) => {
        if (compareIds?.includes(id)) setCompareIds(null)
        testRuns.deleteRun(id).catch((e) => setErrorMessage(errorToastText(e)))
    }, [testRuns, compareIds])
    const deleteAllRuns = useCallback(() => {
        setCompareIds(null)
        testRuns.deleteAll().catch((e) => setErrorMessage(errorToastText(e)))
    }, [testRuns])
    const tryItDisabled = !agentId
        ? 'Publish the agent to try it.'
        : !tryItModel
            ? 'Add an LLM key on the System keys page to try the agent.'
            : null

    // Try it runs the draft, so what's waiting is saved first
    const runTryIt = useCallback(async () => {
        try {
            await flushDraft()
        } catch (e) {
            setErrorMessage(errorToastText(e, 'The draft couldn’t be saved.'))
            return
        }
        void testRuns.run()
    }, [flushDraft, testRuns])

    // The first save of the conversation default publishes it; after that, Commit replaces Save
    const handleSave = async (edited: AgentGraph) => {
        if (graph) return
        setSaving(true)
        setErrorMessage(null)
        try {
            await publishDefaultGraph({
                name: edited.name,
                maxIterations: edited.maxIterations,
                entryPoint: edited.entryPoint,
                edges: edited.edges,
                layout: edited.layout,
                nodes: edited.nodes.map(({ nodeId, nodeType, name, config }) => ({ tempId: nodeId, nodeType, name, config })),
            })
            showToast('Conversation default published. Chats run it within a minute.')
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queries.agents().queryKey }),
                queryClient.invalidateQueries({ queryKey: queries.defaultGraph().queryKey }),
            ])
        } catch (e) {
            setErrorMessage(errorToastText(e, 'Publishing the agent failed'))
            showError(e, 'Publishing the agent failed')
        } finally {
            setSaving(false)
        }
    }

    // Commit saves what's waiting, then makes the draft the next version
    const handleCommit = useCallback(async (emitted: AgentGraph, message: string) => {
        if (!agentRef) return
        setErrorMessage(null)
        setCommitting(true)
        try {
            autosave.schedule(snapshotOf(emitted, hasCodingAgentStep(emitted) ? 'CODE' : categoryRef.current.picked))
            const rev = await autosave.flush()
            if (rev == null) throw new Error('There’s nothing to commit: your draft matches the published version.')
            const committed = await commitDraft(agentRef, { rev, ...(message ? { message } : {}) })
            const fresh = isDefault ? await getDefaultGraph() : await getAgentGraph(agentRef.graphId)
            dirtyRef.current = false
            setDirty(false)
            // The draft is gone: the editor starts over on the version it became
            queryClient.setQueryData(queries.agentDraft(agentRef).queryKey, { publishedVersion: committed.version, draft: null, snapshot: null })
            queryClient.setQueryData(graphKey, fresh)
            showToast(`${fresh?.name ?? 'The agent'} v${committed.version} committed. What runs it picks it up within a minute.`)
            await Promise.all([
                queryClient.invalidateQueries({ queryKey: queries.agents().queryKey }),
                queryClient.invalidateQueries({ queryKey: ['helpers'] }),
                queryClient.invalidateQueries({ queryKey: queries.agentVersions(agentRef).queryKey }),
            ])
        } catch (e) {
            setErrorMessage(errorToastText(e, 'The draft couldn’t be committed.'))
        } finally {
            setCommitting(false)
        }
    }, [agentRef, autosave, graphKey, isDefault, queryClient, showToast])

    // A draft from before the latest commit can't be committed: restore or discard it in History
    const staleDraftFrom = draftBase != null && draftBase < version ? draftBase : null
    const staleDraftMessage = staleDraftFrom != null
        ? `v${version} was committed after your draft started from v${staleDraftFrom}. Restore v${version} or discard your draft in History to continue.`
        : null

    const handleDirtyChange = useCallback((value: boolean) => {
        dirtyRef.current = value
        setDirty(value)
    }, [])

    const refreshInstructions = useCallback(async () => {
        await queryClient.fetchQuery({ ...queries.instructions(), staleTime: 0 })
    }, [queryClient])

    const title = graph?.name ?? (isDefault ? 'Conversation default' : routeGraphId)
    const editorPath = editorPathOf(kind, agentId ?? routeGraphId)

    let body
    if (query.isPending || (agentRef !== null && draftQuery.isPending)) {
        body = <LoadingCard label="Loading the agent…" />
    } else if (query.isError && !graph) {
        body = <ErrorCard title={`The agent ${isDefault ? '' : `${routeGraphId} `}could not be loaded`} error={query.error} onRetry={() => void query.refetch()} />
    } else {
        body = (
            <AgentEditor
                key={agentId ?? 'new'}
                graph={editorGraph}
                breadcrumbs={[{ label: 'Agents', onClick: () => leave('/default-agents') }]}
                category={isDefault ? undefined : draftCategory}
                categoryOptions={isDefault ? undefined : shownCategoryOptions}
                onCategoryChange={(value) => {
                    if (value !== 'CODE') setDraftCategoryChoice(value)
                }}
                instructions={instructions}
                conditionOptions={CONDITION_OPTIONS}
                vendors={vendors}
                getModelsForVendor={getModelsForVendor}
                saving={saving}
                errorMessage={errorMessage ?? (autosave.status === 'failed' ? autosave.error : null) ?? staleDraftMessage}
                onSave={(edited) => void handleSave(edited)}
                draft={openDraft}
                version={version}
                draftFrom={staleDraftFrom ?? undefined}
                draftStatus={agentRef ? autosave.status : null}
                onCommit={agentRef ? (edited, message) => void handleCommit(edited, message) : undefined}
                committing={committing}
                otherChanges={agentRef !== null && draftCategory !== publishedCategory}
                onShowHistory={agentRef ? () => leave(`${editorPath}/history`) : undefined}
                onDirtyChange={handleDirtyChange}
                onDraftChange={setDraft}
                onRequestCreateInstruction={() => window.open('/instructions/new', '_blank')}
                instructionEditHref={(instructionId) => `/instructions/${encodeURIComponent(instructionId)}`}
                onRefreshInstructions={refreshInstructions}
                readableKeys={readableKeys}
                helperLibrary={helperLibrary}
                ownTools={system ? NO_OWN_TOOLS : ownToolsQuery.data}
                specApi={specApi}
                labels={system ? { commitHint: 'Commit makes your draft v{version}, the version every chat and action that runs this agent uses.' } : undefined}
                tryIt={(
                    <>
                        <TryItModelPicker vendors={tryItVendors} value={tryItModel} onChange={setTryItModel} />
                        <AgentTryIt
                            prompt={testRuns.prompt}
                            onPromptChange={testRuns.setPrompt}
                            onRun={() => void runTryIt()}
                            onStop={() => void testRuns.stop()}
                            runs={tryItRuns}
                            shownRunId={testRuns.shownRunId}
                            onShowRun={(id) => {
                                setCompareIds(null)
                                testRuns.showRun(id)
                            }}
                            onDeleteRun={deleteRun}
                            onDeleteAll={deleteAllRuns}
                            onCompare={startCompare}
                            replyBox={shownRun?.awaiting ? (
                                <RunRequestDock
                                    key={`${shownRun.id}:${String(shownRun.awaiting.request_id ?? '')}`}
                                    request={runRequestOf(shownRun.awaiting)}
                                    canAnswer
                                    onAnswer={testRuns.answer}
                                    onStop={() => void testRuns.stop()}
                                    showCall
                                />
                            ) : undefined}
                            disabledReason={tryItDisabled}
                            labels={{
                                note: 'Test run · runs your draft (the committed version when you have none) on the admin account’s keys · counts in its usage, kept with the agent until you delete it, not saved to chats, not learned into memory.',
                            }}
                            data-testid="agent-try-it"
                        />
                    </>
                )}
                run={shownRun ? {
                    events: shownRun.events,
                    isLive: shownRun.status === 'running',
                    answer: shownRun.answer ? <TextContainer content={shownRun.answer} variant="turn" /> : undefined,
                } : null}
                runName={shownRun ? `Run ${shownRun.number}` : undefined}
                onHideRun={() => testRuns.showRun(null)}
                compare={compare}
                banner={graph?.isSystem || isDefault ? (
                    <div className={styles.banner} role="note" data-testid="agent-editor-system-note">
                        {graph
                            ? 'A System agent: your edits save to your own draft as you go, and Commit makes them the version every chat and action that runs it picks up within a minute.'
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
    const { graphId = '' } = useParams<{ graphId: string }>()
    return (
        <DesktopOnly title="Agent" subject="Agents" aside={<PhoneAgentDetails kind={kind} />}>
            {/* One editor per agent: after an Import lands here, nothing of the previous agent carries over */}
            <AgentEditorPage key={`${kind}:${graphId}`} kind={kind} />
        </DesktopOnly>
    )
}
