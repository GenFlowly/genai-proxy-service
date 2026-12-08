import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { useTranslation } from 'react-i18next'
import { AgentEditor, AgentTryIt, DEFAULT_NODE_TYPE_INFOS, Icon, TextContainer } from '@genflowly/component-library'
import type {
    AgentGraph,
    AgentSpecApi,
    ConditionOption,
    HelperLibrary,
    InstructionOption,
    LibraryHelper,
    NodeCatalogEntry,
} from '@genflowly/component-library'
import Navbar from '../../../components/navbar/Navbar'
import MobileHeader from '../../../components/widgets/MobileHeader/MobileHeader'
import { useAuth } from '../../../context/AuthContext'
import { useAI } from '../../../context/AIContext'
import { RunReplyBox } from '../../../components/widgets/CenterWidgets/ConversationListWidget/RunReplyBox'
import { useAgentTestRuns } from './useAgentTestRuns'
import { useLayout } from '../../../context/LayoutContext'
import { useDocumentTitle } from '../../../hooks/useDocumentTitle'
import { checkAgentDraft, createGraphAgent, forkAgent, getAgent, getAgentValidation, getCachedAgent, updateAgent } from '../../../services/agentsService'
import { getCustomerInstructions } from '../../../services/instructionService'
import { deleteHelper, listHelpers, saveHelper } from '../../../services/helpersService'
import {
    checkAgentSpec,
    downloadSpec,
    exportAgentSpec,
    importAgentSpec,
    renderAgentSpec,
} from '../../../services/agentSpecService'
import { useProviderCatalog } from '../../../hooks/queries/useProviderCatalog'
import { getNodePresets } from '../../../services/nodePresetsService'
import { getTextGenerationModels } from '../../../services/getTextGenerationModelsService'
import { AGENT_EDITOR_MIN_WIDTH } from '../../../constants/breakpoints'
import { AIVendor, catalogIdFor } from '../../../constants/vendors'
import { ICONS } from '../../../constants/icons'
import { useVendorDisplayNames } from '../../../hooks/useVendorDisplayNames'
import { APIKeyStatus } from '../../../models/storeCustomerVendorAPIKeys.models'
import {
    AGENT_CATEGORIES,
    Agent,
    AgentCategory,
    AgentValidationResponse,
    CreateGraphAgentRequest,
    NewAgentNode,
    UpdateAgentNodePatch,
    UpdateAgentRequest,
    agentCategory,
} from '../../../models/agents.models'
import { InstructionResponse } from '../../../models/instruction.models'
import { NodePreset } from '../../../models/nodePresets.models'
import styles from './GraphAgentEditorPage.module.scss'

// ── Constants ─────────────────────────────────────────────────────────────────

/** A picked file's text. */
function readText(file: File): Promise<string> {
    if (typeof file.text === 'function') return file.text()
    return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(String(reader.result ?? ''))
        reader.onerror = () => reject(reader.error)
        reader.readAsText(file)
    })
}

/** Editor-created nodes carry ids with this prefix until the server assigns real ones. */
const TEMP_NODE_ID_PREFIX = 'new-'

const DESKTOP_MIN_WIDTH_QUERY = `(min-width: ${AGENT_EDITOR_MIN_WIDTH}px)`

const COPIED_LABEL_DURATION_MS = 2000

const INSTRUCTION_PREVIEW_LENGTH = 200
/** How long the editor waits after an edit before checking the draft. */
const DRAFT_CHECK_DELAY_MS = 400

/** Condition keys the runtime exposes for conditional edges. */
const CONDITION_DEFS: ReadonlyArray<{ key: string; type: ConditionOption['type']; labelKey: string }> = [
    { key: 'needs_rewrite', type: 'bool', labelKey: 'agentsPage.graphEditorPage.conditions.needsRewrite' },
    { key: 'needs_more_context', type: 'bool', labelKey: 'agentsPage.graphEditorPage.conditions.needsMoreContext' },
    { key: 'retrieval_results', type: 'list_empty', labelKey: 'agentsPage.graphEditorPage.conditions.retrievalResultsEmpty' },
    { key: 'error', type: 'bool', labelKey: 'agentsPage.graphEditorPage.conditions.errorOccurred' },
]

// ── Helpers ───────────────────────────────────────────────────────────────────

/** Latest version of each instruction as an editor InstructionOption, with every listed version's text. */
export function toInstructionOptions(list: InstructionResponse[]): InstructionOption[] {
    const byId = new Map<string, InstructionResponse>()
    const textsById = new Map<string, Record<number, string>>()
    list.forEach(inst => {
        const existing = byId.get(inst.id)
        if (!existing || inst.version > existing.version) byId.set(inst.id, inst)
        textsById.set(inst.id, { ...textsById.get(inst.id), [inst.version]: inst.instruction ?? '' })
    })
    return Array.from(byId.values())
        .map(inst => ({
            instructionId: inst.id,
            name: inst.name,
            latestVersion: inst.version,
            preview: (inst.instruction ?? '').slice(0, INSTRUCTION_PREVIEW_LENGTH),
            text: inst.instruction ?? '',
            versionTexts: textsById.get(inst.id),
        }))
        .sort((a, b) => (a.name || '').localeCompare(b.name || ''))
}

/** The page that edits an instruction; the editor opens it in a new tab. */
export const instructionEditHref = (instructionId: string) =>
    `/instructions/${encodeURIComponent(instructionId)}/edit`

/**
 * Diffs the graph emitted by the editor against the loaded agent into a
 * minimal UpdateAgentRequest: top-level fields only when changed, changed
 * existing nodes as patches, `new-*` nodes as addNodes, and loaded nodes
 * missing from the emitted graph as removeNodeIds.
 */
export function buildUpdateAgentRequest(loaded: Agent, emitted: AgentGraph): UpdateAgentRequest {
    const req: UpdateAgentRequest = {}
    if (emitted.name !== loaded.name) req.name = emitted.name
    if (emitted.maxIterations !== loaded.maxIterations) req.maxIterations = emitted.maxIterations
    if (emitted.entryPoint !== loaded.entryPoint) req.entryPoint = emitted.entryPoint
    if (emitted.edges !== loaded.edges) req.edges = emitted.edges
    if (emitted.layout !== undefined && emitted.layout !== loaded.layout) req.layout = emitted.layout
    if ((emitted.inputName ?? '') !== (loaded.inputName ?? '')) req.inputName = emitted.inputName ?? ''

    const loadedById = new Map(loaded.nodes.map(n => [n.nodeId, n]))
    const patches: UpdateAgentNodePatch[] = []
    const addNodes: NewAgentNode[] = []

    emitted.nodes.forEach(node => {
        if (node.nodeId.startsWith(TEMP_NODE_ID_PREFIX)) {
            addNodes.push({ tempId: node.nodeId, nodeType: node.nodeType, name: node.name, config: node.config })
            return
        }
        const before = loadedById.get(node.nodeId)
        if (!before) return
        const patch: UpdateAgentNodePatch = { nodeId: node.nodeId }
        if (node.name !== before.name) patch.name = node.name
        if (node.config !== before.config) patch.config = node.config
        if (patch.name !== undefined || patch.config !== undefined) patches.push(patch)
    })

    const emittedIds = new Set(emitted.nodes.map(n => n.nodeId))
    const removeNodeIds = loaded.nodes.filter(n => !emittedIds.has(n.nodeId)).map(n => n.nodeId)

    if (patches.length > 0) req.nodes = patches
    if (addNodes.length > 0) req.addNodes = addNodes
    if (removeNodeIds.length > 0) req.removeNodeIds = removeNodeIds
    return req
}

/** Whether the viewport is wide enough for the visual editor. */
function useIsDesktop(): boolean {
    const [isDesktop, setIsDesktop] = useState(() => window.matchMedia(DESKTOP_MIN_WIDTH_QUERY).matches)
    useEffect(() => {
        const update = () => setIsDesktop(window.matchMedia(DESKTOP_MIN_WIDTH_QUERY).matches)
        update()
        window.addEventListener('resize', update)
        return () => window.removeEventListener('resize', update)
    }, [])
    return isDesktop
}

// ── DesktopNeededNotice ───────────────────────────────────────────────────────

/** Shown instead of the editor on small screens, with the link to open on a desktop. */
function DesktopNeededNotice({ graphId }: { graphId?: string }) {
    const { t } = useTranslation()
    const [copied, setCopied] = useState(false)
    const agentsUrl = `${window.location.origin}/agents/`
    const agentSegment = graphId ?? 'new'
    const desktopUrl = `${agentsUrl}${agentSegment}`

    useEffect(() => {
        if (!copied) return
        const timer = setTimeout(() => setCopied(false), COPIED_LABEL_DURATION_MS)
        return () => clearTimeout(timer)
    }, [copied])

    const copyUrl = async () => {
        try {
            await navigator.clipboard.writeText(desktopUrl)
            setCopied(true)
        } catch (err) {
            console.error('Failed to copy:', err)
        }
    }

    return (
        <div className={styles.mobilePage}>
            <MobileHeader title={t('agentsPage.graphEditorPage.desktopNeededTitle')} swipeBack={{ to: '/agents' }} />
            <div className={styles.mobileNotice}>
                <span className={styles.mobileNoticeIcon} aria-hidden="true">🖥️</span>
                <h1 className={styles.mobileNoticeTitle}>{t('agentsPage.graphEditorPage.desktopNeededTitle')}</h1>
                <p className={styles.mobileNoticeBody}>
                    {t(graphId ? 'agentsPage.graphEditorPage.desktopNeededEditBody' : 'agentsPage.graphEditorPage.desktopNeededCreateBody')}
                </p>
                <code className={styles.desktopUrl} data-testid="agent-desktop-url">
                    {agentsUrl}<wbr />{agentSegment}
                </code>
                <button type="button" className={styles.copyUrlBtn} onClick={copyUrl}>
                    {t(copied ? 'common.copyToClipboard.copied' : 'common.copyToClipboard.copy')}
                </button>
                <Link to="/agents" className={styles.backLink}>
                    {t('agentsPage.graphEditorPage.backToAgents')}
                </Link>
            </div>
        </div>
    )
}

// ── GraphAgentEditorPage ──────────────────────────────────────────────────────

/**
 * Full-screen agent editor. On desktop it renders the library's AgentEditor
 * (Steps, Graph and Code views); on small screens agents can't be opened, so
 * it shows a notice with the link to open on a desktop.
 */
export default function GraphAgentEditorPage() {
    const { t } = useTranslation()
    const vendorDisplayName = useVendorDisplayNames()
    const { graphId } = useParams<{ graphId: string }>()
    const navigate = useNavigate()
    // From the agents list: "Open in editor at this step" and the dock's Try it.
    const [searchParams] = useSearchParams()
    const initialStepId = searchParams.get('step')
    const focusTryIt = searchParams.get('tryIt') === '1'
    const { setLeftSidebarExpanded, setRightSidebarExpanded } = useLayout()
    const { getAccessTokenSilently, customerId, aiVendorAPIKeyStatusList } = useAuth()
    const isDesktop = useIsDesktop()
    const isNew = !graphId || graphId === 'new'

    const [agent, setAgent] = useState<Agent | null>(null)
    const [readableKeys, setReadableKeys] = useState<AgentValidationResponse['readableKeys'] | undefined>(undefined)
    const [helpers, setHelpers] = useState<LibraryHelper[]>([])
    const { data: providerCatalog } = useProviderCatalog()
    const [loadError, setLoadError] = useState<string | null>(null)
    const [instructions, setInstructions] = useState<InstructionOption[]>([])
    const [presets, setPresets] = useState<NodePreset[]>([])
    const [saving, setSaving] = useState(false)
    const [errorMessage, setErrorMessage] = useState<string | null>(null)
    const [dirty, setDirty] = useState(false)
    // Leaving with unsaved steps asks first, as browser back does. Read through
    // a ref, so callbacks built on it keep their identity while the draft changes.
    const dirtyRef = useRef(dirty)
    useEffect(() => { dirtyRef.current = dirty }, [dirty])
    const leave = useCallback((path: string) => {
        if (dirtyRef.current && !window.confirm(t('agentsPage.graphEditorPage.unsavedChangesWarning'))) return
        navigate(path)
    }, [navigate, t])
    const [forking, setForking] = useState(false)
    // Category for NEW agents (existing agents save category changes immediately)
    const [newAgentCategory, setNewAgentCategory] = useState<AgentCategory>('CONVERSATION')

    const isReadOnly = !!agent?.isSystem

    // Try it runs the saved agent on the chat's first model (the vendor its
    // "Platform default" steps use). A vendor switched off in the Models card
    // stays in the config with no model, and the chat skips it, so Try it does too.
    const { config: aiConfigs } = useAI()
    const tryItConfig = aiConfigs.find(c => c.aiVendor && c.model?.trim())
    const testRuns = useAgentTestRuns(isNew ? null : agent?.graphId ?? null, tryItConfig, getAccessTokenSilently)
    const shownRun = testRuns.runs.find(r => r.id === testRuns.shownRunId)
    const tryItLabels = useMemo(() => ({
        title: t('agentsPage.graphEditorPage.tryIt.title'),
        placeholder: t('agentsPage.graphEditorPage.tryIt.placeholder'),
        note: t('agentsPage.graphEditorPage.tryIt.note'),
        run: t('agentsPage.graphEditorPage.tryIt.run'),
        stop: t('agentsPage.graphEditorPage.tryIt.stop'),
        chip: t('agentsPage.graphEditorPage.tryIt.chip'),
        chipRunning: t('agentsPage.graphEditorPage.tryIt.chipRunning'),
        chipStopped: t('agentsPage.graphEditorPage.tryIt.chipStopped'),
        chipFailed: t('agentsPage.graphEditorPage.tryIt.chipFailed'),
        runTitle: t('agentsPage.graphEditorPage.tryIt.runTitle'),
        justNow: t('agentsPage.graphEditorPage.tryIt.justNow'),
        minutesAgo: t('agentsPage.graphEditorPage.tryIt.minutesAgo'),
        testRun: t('agentsPage.graphEditorPage.tryIt.testRun'),
    }), [t])
    const tryItDisabled = isNew
        ? t('agentsPage.graphEditorPage.tryIt.saveFirst')
        : !tryItConfig
            ? t('agentsPage.graphEditorPage.tryIt.noModel')
            : null

    useEffect(() => {
        setLeftSidebarExpanded(false)
        setRightSidebarExpanded(false)
    }, [setLeftSidebarExpanded, setRightSidebarExpanded])

    // Load the agent (existing graphs only) — desktop editor path. Paints the
    // session-cached copy instantly, then revalidates; identical fresh content
    // never resets the canvas, and a failed revalidation keeps the cached view.
    useEffect(() => {
        if (isNew || !graphId || !isDesktop) return
        let cancelled = false

        const cached = getCachedAgent(graphId)
        if (cached) {
            setAgent(cached)
            setLoadError(null)
        }

        const load = async () => {
            try {
                const token = await getAccessTokenSilently()
                const found = await getAgent(token, graphId)
                if (!cancelled) {
                    if (!cached || JSON.stringify(cached) !== JSON.stringify(found)) setAgent(found)
                    setLoadError(null)
                }
            } catch (err: any) {
                if (!cancelled && !cached) setLoadError(err?.message ?? t('agentsPage.graphEditorPage.loadFailed'))
            }
        }
        load()
        return () => { cancelled = true }
    }, [graphId, isNew, isDesktop, getAccessTokenSilently, t])

    // Each step's variables come from the server's check of the agent. The latest check wins, so a
    // slow one never replaces a newer one; a failed one leaves tags with names made from their keys.
    const checkSeq = useRef(0)
    const showCheck = useCallback(
        async (check: (token: string) => Promise<AgentValidationResponse>) => {
            const seq = ++checkSeq.current
            try {
                const token = await getAccessTokenSilently()
                const result = await check(token)
                if (seq === checkSeq.current) setReadableKeys(result.readableKeys)
            } catch {
                if (seq === checkSeq.current) setReadableKeys(undefined)
            }
        },
        [getAccessTokenSilently],
    )

    // The saved agent's check; it follows every save.
    useEffect(() => {
        const checkedId = agent?.graphId
        if (!checkedId || !isDesktop) {
            // Leaving a saved agent: its check, if still on the way, no longer counts.
            checkSeq.current++
            return
        }
        showCheck(token => getAgentValidation(token, checkedId))
    }, [agent, isDesktop, showCheck])

    // The draft's check, a moment after each edit: before a save, a new agent's steps and a new step
    // still list what earlier steps write.
    const [draft, setDraft] = useState<AgentGraph | null>(null)
    // The agent's name as edited so far, so a rename shows in the tab before it's saved.
    useDocumentTitle([draft?.name ?? agent?.name, t('agentsPage.agentsPage.title')])
    const draftCategory = agent ? agentCategory(agent) : newAgentCategory
    useEffect(() => {
        if (!draft || isReadOnly || !isDesktop) return
        const timer = setTimeout(
            () => showCheck(token => checkAgentDraft(token, draft, draftCategory)),
            DRAFT_CHECK_DELAY_MS,
        )
        return () => clearTimeout(timer)
    }, [draft, draftCategory, isReadOnly, isDesktop, showCheck])

    // The helper library; reloaded with every save, so "used by" counts follow the saved agents.
    const loadHelpers = useCallback(async () => {
        const token = await getAccessTokenSilently()
        setHelpers(await listHelpers(token))
    }, [getAccessTokenSilently])

    useEffect(() => {
        if (!isDesktop) return
        loadHelpers().catch(() => setHelpers([]))
    }, [agent, isDesktop, loadHelpers])

    // Helpers run on any vendor the account has a key for; the other built-in
    // providers, and any a helper already uses, are listed without one.
    const helperLibrary = useMemo<HelperLibrary>(() => {
        const keyed = new Set(
            (aiVendorAPIKeyStatusList ?? [])
                .filter(s => s.status === APIKeyStatus.VALID || s.isAPIKeyValid)
                .map(s => catalogIdFor(s.aiVendor))
        )
        const inUse = new Set(helpers.map(h => h.vendor).filter((v): v is string => !!v))
        const providers = providerCatalog?.providers ?? []
        const listed = providers.filter(p => p.native || keyed.has(p.id) || inUse.has(p.id))
        const unlisted = Array.from(inUse).filter(v => !providers.some(p => p.id === v))
        return {
            helpers,
            vendors: [
                ...listed.map(p => ({ id: p.id, label: p.displayName, hasKey: keyed.has(p.id) })),
                ...unlisted.map(v => ({ id: v, label: vendorDisplayName(v), hasKey: keyed.has(v) })),
            ],
            getModelsForVendor: async (vendor: string) =>
                providers.find(p => p.id === vendor)?.models.map(m => m.name) ?? [],
            onSave: async (draft, helperId) => {
                const saved = await saveHelper(await getAccessTokenSilently(), draft, helperId)
                await loadHelpers()
                return saved
            },
            onDelete: async helperId => {
                const result = await deleteHelper(await getAccessTokenSilently(), helperId)
                if (result.deleted) await loadHelpers()
                return result
            },
        }
    }, [helpers, aiVendorAPIKeyStatusList, providerCatalog, vendorDisplayName, getAccessTokenSilently, loadHelpers])

    // The Code view, Import and Export: the spec endpoints. Export downloads the
    // export endpoint's text as it is; an imported file opens as the new agent.
    // The agent is read through a ref: a new api makes the Code view render its
    // text again, so a category-only change must leave it as it is.
    const agentRef = useRef(agent)
    useEffect(() => { agentRef.current = agent }, [agent])
    const hasAgent = agent != null
    const specApi = useMemo<AgentSpecApi>(() => ({
        render: async (g, category, format) => renderAgentSpec(await getAccessTokenSilently(), g, category, format),
        check: async (text, format, stepIds) =>
            checkAgentSpec(await getAccessTokenSilently(), text, format, stepIds),
        exportFile: hasAgent
            ? format => {
                const run = async () => {
                    const current = agentRef.current
                    if (!current) return
                    try {
                        const text = await exportAgentSpec(await getAccessTokenSilently(), current.graphId, format)
                        downloadSpec(text, current.name, format)
                    } catch (err: any) {
                        setErrorMessage(err?.message ?? t('agentsPage.graphEditorPage.exportFailed'))
                    }
                }
                run()
            }
            : undefined,
        importFile: async file => {
            // The import opens as the new agent, leaving this one: ask before anything is created.
            if (dirtyRef.current && !window.confirm(t('agentsPage.graphEditorPage.unsavedChangesWarning'))) return
            try {
                const text = await readText(file)
                const format = /\.json$/i.test(file.name) ? 'json' : /\.ya?ml$/i.test(file.name) ? 'yaml' : undefined
                const result = await importAgentSpec(await getAccessTokenSilently(), text, format)
                if ('issues' in result) return { issues: result.issues }
                navigate(`/agents/${result.agent.graphId}`)
            } catch (err: any) {
                // A refused or failed request shows where an import's issues do.
                return { issues: [{ message: err?.message ?? String(err) }] }
            }
        },
    }), [hasAgent, getAccessTokenSilently, navigate, t])

    // Load instructions (instruction picker) and node presets (palette) for
    // each agent opened here: an import can add instructions.
    useEffect(() => {
        if (!isDesktop) return
        let cancelled = false
        const load = async () => {
            const token = await getAccessTokenSilently()
            const loadInstructions = async () => {
                try {
                    const data = await getCustomerInstructions(token)
                    if (!cancelled) setInstructions(toInstructionOptions(data.instructions ?? []))
                } catch (err) {
                    console.error('Failed to load instructions', err)
                    if (!cancelled) setInstructions([])
                }
            }
            // Non-fatal: without presets the palette's "Node types" primitives still work
            const loadPresets = async () => {
                try {
                    const data = await getNodePresets(token)
                    if (!cancelled) setPresets(data.presets ?? [])
                } catch (err) {
                    console.error('Failed to load node presets', err)
                    if (!cancelled) setPresets([])
                }
            }
            await Promise.all([loadInstructions(), loadPresets()])
        }
        load().catch(err => console.error('Failed to load editor data', err))
        return () => { cancelled = true }
    }, [isDesktop, getAccessTokenSilently, graphId])

    // Unsaved-changes guards: full page unloads + browser back navigation
    useEffect(() => {
        if (!dirty) return
        const handleBeforeUnload = (e: BeforeUnloadEvent) => {
            e.preventDefault()
            e.returnValue = ''
        }
        const handlePopState = () => {
            if (!window.confirm(t('agentsPage.graphEditorPage.unsavedChangesWarning'))) {
                window.history.forward()
            }
        }
        window.addEventListener('beforeunload', handleBeforeUnload)
        window.addEventListener('popstate', handlePopState)
        return () => {
            window.removeEventListener('beforeunload', handleBeforeUnload)
            window.removeEventListener('popstate', handlePopState)
        }
    }, [dirty, t])

    // Node model preference: only vendors the customer has a valid API key
    // for are offered (the graph runs on the customer's own keys).
    const vendors = useMemo(
        () =>
            (aiVendorAPIKeyStatusList ?? [])
                .filter(s => s.status === APIKeyStatus.VALID || s.isAPIKeyValid)
                .map(s => ({
                    id: s.aiVendor,
                    label: vendorDisplayName(s.aiVendor),
                })),
        [aiVendorAPIKeyStatusList, vendorDisplayName]
    )

    const getModelsForVendor = useCallback(
        async (vendor: string): Promise<string[]> => {
            if (!customerId) return []
            const token = await getAccessTokenSilently()
            const response = await getTextGenerationModels(token, customerId, {
                aiVendor: [vendor as AIVendor],
            })
            return response.aiVendorModelList?.find(v => v.aiVendor === vendor)?.modelsList ?? []
        },
        [customerId, getAccessTokenSilently]
    )

    // The editor resets its draft whenever `graph` changes identity, so it only
    // changes when a graph field does: a category save leaves unsaved edits alone.
    const graphJson = useMemo(() => {
        if (!agent) return null
        const value: AgentGraph = {
            graphId: agent.graphId,
            name: agent.name,
            isDefault: agent.isDefault,
            entryPoint: agent.entryPoint,
            maxIterations: agent.maxIterations,
            ...(agent.inputName ? { inputName: agent.inputName } : {}),
            edges: agent.edges,
            layout: agent.layout,
            nodes: agent.nodes.map(n => ({
                nodeId: n.nodeId,
                nodeType: n.nodeType,
                name: n.name,
                config: n.config,
            })),
        }
        return JSON.stringify(value)
    }, [agent])
    const graph: AgentGraph | null = useMemo(() => (graphJson ? JSON.parse(graphJson) : null), [graphJson])

    // Pre-made palette nodes from the API, mapped onto the library's catalog
    // shape. hasPrompt comes from the underlying primitive; an empty
    // requiredAttributes list is passed as undefined so the palette falls back
    // to the primitive's contract lines.
    const nodeCatalog: NodeCatalogEntry[] = useMemo(
        () => presets.map(preset => ({
            nodeType: preset.nodeType,
            label: preset.name,
            description: preset.description,
            defaultConfig: preset.config,
            hasPrompt: DEFAULT_NODE_TYPE_INFOS.find(i => i.nodeType === preset.nodeType)?.hasPrompt ?? false,
            requiredAttributes: preset.requiredAttributes?.length ? preset.requiredAttributes : undefined,
        })),
        [presets],
    )

    const conditionOptions: ConditionOption[] = useMemo(
        () => CONDITION_DEFS.map(def => ({ key: def.key, type: def.type, label: t(def.labelKey) })),
        [t],
    )

    const handleSave = useCallback(async (emitted: AgentGraph) => {
        setErrorMessage(null)
        setSaving(true)
        try {
            const token = await getAccessTokenSilently()
            if (!agent) {
                // /agents/new — every node still carries its temp id
                const req: CreateGraphAgentRequest = {
                    name: emitted.name,
                    maxIterations: emitted.maxIterations,
                    entryPoint: emitted.entryPoint,
                    edges: emitted.edges,
                    category: newAgentCategory,
                    ...(emitted.layout !== undefined ? { layout: emitted.layout } : {}),
                    ...(emitted.inputName ? { inputName: emitted.inputName } : {}),
                    ...(emitted.isDefault !== undefined ? { isDefault: emitted.isDefault } : {}),
                    nodes: emitted.nodes.map(n => ({
                        tempId: n.nodeId,
                        nodeType: n.nodeType,
                        name: n.name,
                        config: n.config,
                    })),
                }
                const created = await createGraphAgent(token, req)
                setDirty(false)
                setAgent(created)
                navigate(`/agents/${created.graphId}`, { replace: true })
            } else {
                // Own agents only — System agents are read-only (edits 403)
                // and are copied via the explicit Fork button instead.
                const req = buildUpdateAgentRequest(agent, emitted)
                if (Object.keys(req).length === 0) return
                const updated = await updateAgent(token, agent.graphId, req)
                setDirty(false)
                setAgent(updated)
            }
        } catch (err: any) {
            setErrorMessage(err?.message ?? t('agentsPage.graphEditorPage.saveFailed'))
        } finally {
            setSaving(false)
        }
    }, [agent, newAgentCategory, getAccessTokenSilently, navigate, t])

    // Fork the read-only System agent into an editable copy and open it
    const handleFork = useCallback(async () => {
        if (!agent) return
        setForking(true)
        setErrorMessage(null)
        try {
            const token = await getAccessTokenSilently()
            const fork = await forkAgent(token, agent.graphId)
            setAgent(fork)
            navigate(`/agents/${fork.graphId}`, { replace: true })
        } catch (err: any) {
            setErrorMessage(err?.message ?? t('agentsPage.graphEditorPage.forkFailed'))
        } finally {
            setForking(false)
        }
    }, [agent, getAccessTokenSilently, navigate, t])

    // Category changes on an existing own agent save immediately (the graph
    // save button only activates on canvas edits).
    const handleCategoryChange = useCallback(async (value: AgentCategory) => {
        if (!agent) {
            setNewAgentCategory(value)
            return
        }
        const previous = agent
        setAgent({ ...agent, category: value })
        try {
            const token = await getAccessTokenSilently()
            const updated = await updateAgent(token, agent.graphId, { category: value })
            setAgent(current => (current?.graphId === updated.graphId ? updated : current))
        } catch (err: any) {
            setAgent(previous)
            setErrorMessage(err?.message ?? t('agentsPage.graphEditorPage.saveFailed'))
        }
    }, [agent, getAccessTokenSilently, t])

    const handleDirtyChange = useCallback((value: boolean) => setDirty(value), [])

    const categoryLabel = useCallback(
        (c: AgentCategory) => t(`agentsPage.categories.${c === 'TITLE_CREATOR' ? 'titleCreator' : c.toLowerCase()}`),
        [t],
    )

    const categoryOptions = useMemo(
        () => AGENT_CATEGORIES.map(c => ({ value: c, label: categoryLabel(c) })),
        [categoryLabel],
    )

    const breadcrumbs = useMemo(() => {
        const toAgents = () => leave('/agents')
        return [
            { label: t('agentsPage.agentsPage.title'), onClick: toAgents },
            { label: categoryLabel(agent ? agentCategory(agent) : newAgentCategory), onClick: toAgents },
        ]
    }, [agent, newAgentCategory, categoryLabel, leave, t])

    const handleRequestCreateInstruction = useCallback(() => {
        window.open('/instructions', '_blank')
    }, [])

    // After an instruction is edited in another tab, Refresh shows its new text.
    // A failure rejects, and the editor says so.
    const refreshInstructions = useCallback(async () => {
        const token = await getAccessTokenSilently()
        const data = await getCustomerInstructions(token)
        setInstructions(toInstructionOptions(data.instructions ?? []))
    }, [getAccessTokenSilently])

    // ── Small screens: notice only ────────────────────────────────────────────

    if (!isDesktop) return <DesktopNeededNotice graphId={isNew ? undefined : graphId} />

    // ── Desktop: full-height visual editor ────────────────────────────────────

    const loading = !isNew && !agent && !loadError

    return (
        <div className={styles.page}>
            <Navbar />

            {isReadOnly && (
                <div className={styles.systemBanner} role="note">
                    <span aria-hidden="true">ℹ️</span>
                    <p>{t('agentsPage.graphEditorPage.systemBanner')}</p>
                    <button
                        type="button"
                        className={styles.forkBtn}
                        onClick={handleFork}
                        disabled={forking}
                        data-testid="graph-editor-fork"
                    >
                        <Icon src={ICONS.GIT_FORK} size={14} />{' '}
                        {forking ? t('agentsPage.graphEditorPage.forking') : t('agentsPage.graphEditorPage.forkToEdit')}
                    </button>
                </div>
            )}

            {loading && (
                <div className={styles.stateContainer}>
                    <div className={styles.spinner} />
                    <p className={styles.stateText}>{t('agentsPage.graphEditorPage.loading')}</p>
                </div>
            )}

            {loadError && (
                <div className={styles.stateContainer}>
                    <span className={styles.stateIcon} aria-hidden="true">⚠️</span>
                    <p className={styles.stateText}>{loadError}</p>
                    <Link to="/agents" className={styles.backLink}>
                        {t('agentsPage.graphEditorPage.backToAgents')}
                    </Link>
                </div>
            )}

            {!loading && !loadError && (
                <div className={styles.editorContainer}>
                    {/* One editor per agent: after an Import or a Fork lands here, nothing
                        of the previous agent (its draft, its Code view text) carries over. */}
                    <AgentEditor
                        key={agent?.graphId ?? 'new'}
                        graph={graph}
                        initialStepId={initialStepId}
                        breadcrumbs={breadcrumbs}
                        category={agent ? agentCategory(agent) : newAgentCategory}
                        categoryOptions={isReadOnly ? undefined : categoryOptions}
                        onCategoryChange={value => handleCategoryChange(value as AgentCategory)}
                        nodeCatalog={nodeCatalog}
                        instructions={instructions}
                        conditionOptions={conditionOptions}
                        vendors={vendors}
                        getModelsForVendor={getModelsForVendor}
                        readOnly={isReadOnly}
                        saving={saving}
                        errorMessage={errorMessage}
                        onSave={handleSave}
                        onDirtyChange={handleDirtyChange}
                        onDraftChange={setDraft}
                        onRequestCreateInstruction={handleRequestCreateInstruction}
                        instructionEditHref={instructionEditHref}
                        onRefreshInstructions={refreshInstructions}
                        readableKeys={readableKeys}
                        helperLibrary={helperLibrary}
                        specApi={specApi}
                        tryIt={
                            <AgentTryIt
                                prompt={testRuns.prompt}
                                onPromptChange={testRuns.setPrompt}
                                onRun={testRuns.run}
                                onStop={testRuns.stop}
                                runs={testRuns.runs}
                                shownRunId={testRuns.shownRunId}
                                onShowRun={testRuns.setShownRunId}
                                replyBox={shownRun?.awaiting ? (
                                    <RunReplyBox
                                        prompt={shownRun.awaiting.prompt}
                                        onSend={testRuns.reply}
                                    />
                                ) : undefined}
                                disabledReason={tryItDisabled}
                                autoFocus={focusTryIt}
                                labels={tryItLabels}
                            />
                        }
                        run={shownRun ? {
                            events: shownRun.events,
                            isLive: shownRun.status === 'running',
                            answer: shownRun.answer ? <TextContainer content={shownRun.answer} variant="turn" /> : undefined,
                        } : null}
                        runName={shownRun ? t('agentsPage.graphEditorPage.tryIt.runName', { n: shownRun.number }) : undefined}
                        onHideRun={() => testRuns.setShownRunId(null)}
                    />
                </div>
            )}
        </div>
    )
}
