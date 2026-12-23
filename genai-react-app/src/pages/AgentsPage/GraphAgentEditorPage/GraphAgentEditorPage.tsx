import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router'
import { useTranslation } from 'react-i18next'
import { AgentEditor, AgentTryIt, DEFAULT_STEP_CHOICES, Icon, PillButton, RunRequestDock, TextContainer, codingAgentNodeTypes, formatDuration, formatUsd, runRequestOf } from '@genflowly/component-library'
import type { CodingAgentModels, CompareRun, StepChoice } from '@genflowly/component-library'
import type {
    AgentGraph,
    AgentSpecApi,
    ConditionOption,
    HelperLibrary,
    InstructionOption,
    LibraryHelper,
} from '@genflowly/component-library'
import Navbar from '../../../components/navbar/Navbar'
import MobileHeader from '../../../components/widgets/MobileHeader/MobileHeader'
import { useAuth } from '../../../context/AuthContext'
import { useAI } from '../../../context/AIContext'
import { AgentTestRun, useAgentTestRuns } from './useAgentTestRuns'
import { formatServerDateTime } from '../../../utils/timeUtils'
import { SavedTestRun } from '../../../services/agentTestRunsService'
import { useLayout } from '../../../context/LayoutContext'
import { useDocumentTitle } from '../../../hooks/useDocumentTitle'
import { applyAgentToCaches, checkAgentDraft, createGraphAgent, forkAgent, getAgent, getAgentValidation, getCachedAgent } from '../../../services/agentsService'
import { commitDraft, getDraft } from '../../../services/versioningService'
import { useDraftAutosave } from '../../../hooks/useDraftAutosave'
import { instructionPath } from '../../InstructionsPage/instructionPaths'
import { getCustomerInstructions, getInstructionVersion } from '../../../services/instructionService'
import { deleteHelper, listHelpers, saveHelper } from '../../../services/helpersService'
import {
    checkAgentSpec,
    downloadSpec,
    exportAgentSpec,
    importAgentSpec,
    renderAgentSpec,
} from '../../../services/agentSpecService'
import { useProviderCatalog } from '../../../hooks/queries/useProviderCatalog'
import { useOwnTools } from '../../../hooks/queries/useOwnTools'
import { getTextGenerationModels } from '../../../services/getTextGenerationModelsService'
import { AGENT_EDITOR_MIN_WIDTH } from '../../../constants/breakpoints'
import { AIVendor, catalogIdFor } from '../../../constants/vendors'
import { ICONS } from '../../../constants/icons'
import { useVendorDisplayNames } from '../../../hooks/useVendorDisplayNames'
import { codingModelsSource, folderChooser, lacksAccount } from '../../../utils/macBridge'
import { APIKeyStatus } from '../../../models/storeCustomerVendorAPIKeys.models'
import {
    AGENT_CATEGORIES,
    Agent,
    AgentCategory,
    AgentValidationResponse,
    CODING_AGENT_NODE_TYPE,
    CreateGraphAgentRequest,
    agentCategory,
    hasCodingAgentStep,
} from '../../../models/agents.models'
import { InstructionResponse } from '../../../models/instruction.models'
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

/** The instruction versions the steps pin, as `[instructionId, version]` pairs. */
export function pinnedInstructionVersions(nodes: readonly { config: string }[]): [string, number][] {
    const pins = new Map<string, [string, number]>()
    for (const node of nodes) {
        try {
            const config = JSON.parse(node.config || '{}') as { instruction_id?: unknown; instruction_version?: unknown }
            if (typeof config.instruction_id === 'string' && typeof config.instruction_version === 'number') {
                pins.set(`${config.instruction_id}#${config.instruction_version}`, [config.instruction_id, config.instruction_version])
            }
        } catch {
            // A step without a readable config pins nothing.
        }
    }
    return Array.from(pins.values())
}

/** The sheet that edits an instruction; the editor opens it in a new tab. */
export const instructionEditHref = (instructionId: string) => instructionPath(instructionId)

/** An agent as one of its versions keeps it: the editor's graph and its category. */
export interface AgentSnapshot {
    name: string
    category: AgentCategory
    maxIterations: number
    inputName?: string | null
    entryPoint: string
    edges: string
    layout?: string | null
    nodes: { nodeId: string; nodeType: string; name: string; config: string }[]
}

export function snapshotOf(graph: AgentGraph, category: AgentCategory): AgentSnapshot {
    return {
        name: graph.name,
        category,
        maxIterations: graph.maxIterations,
        inputName: graph.inputName ?? null,
        entryPoint: graph.entryPoint,
        edges: graph.edges,
        layout: graph.layout ?? null,
        nodes: graph.nodes.map(n => ({ nodeId: n.nodeId, nodeType: n.nodeType, name: n.name, config: n.config })),
    }
}

/**
 * The category picked for a saved agent: the draft's pick, else the published one. Code is never a
 * pick (a Coding agent step makes it), so it reads as Conversation.
 */
export function pickedCategoryOf(draftChoice: AgentCategory | null, agent: Agent): AgentCategory {
    const picked = draftChoice ?? agent.category
    return picked && picked !== 'CODE' ? picked : 'CONVERSATION'
}

/** A saved draft as the editor opens it. */
export function graphOfSnapshot(snapshot: AgentSnapshot, agent: Agent): AgentGraph {
    return {
        graphId: agent.graphId,
        name: snapshot.name,
        isDefault: agent.isDefault,
        entryPoint: snapshot.entryPoint,
        maxIterations: snapshot.maxIterations,
        ...(snapshot.inputName ? { inputName: snapshot.inputName } : {}),
        edges: snapshot.edges,
        ...(snapshot.layout ? { layout: snapshot.layout } : {}),
        nodes: snapshot.nodes.map(n => ({ ...n })),
    }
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

/** The coding CLIs' model lists the Mac app gave last, kept for the next editor open. */
let lastCodingModels: CodingAgentModels | null = null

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
    const { getAccessTokenSilently, customerId, aiVendorAPIKeyStatusList, hostIdentity } = useAuth()
    // This Mac, or an account the server can't reach: only a Coding agent step runs here, so an agent is a Code agent.
    const needsAccount = lacksAccount(hostIdentity)
    const isDesktop = useIsDesktop()
    const isNew = !graphId || graphId === 'new'

    const [agent, setAgent] = useState<Agent | null>(null)
    const [readableKeys, setReadableKeys] = useState<AgentValidationResponse['readableKeys'] | undefined>(undefined)
    const [helpers, setHelpers] = useState<LibraryHelper[]>([])
    const { data: providerCatalog } = useProviderCatalog()
    // The account's own tools for the Tools tab; until they load, a step's own tools read as not available
    const { data: ownTools } = useOwnTools()
    const [loadError, setLoadError] = useState<string | null>(null)
    const [instructions, setInstructions] = useState<InstructionOption[]>([])
    const [saving, setSaving] = useState(false)
    const [errorMessage, setErrorMessage] = useState<string | null>(null)
    const [dirty, setDirty] = useState(false)
    // Read through a ref, so callbacks built on it keep their identity while the draft changes.
    const dirtyRef = useRef(dirty)
    const [forking, setForking] = useState(false)
    // Category for NEW agents; an existing agent's goes into its draft. Never CODE: only a Coding
    // agent step makes an agent a Code agent.
    const [newAgentCategory, setNewAgentCategory] = useState<AgentCategory>('CONVERSATION')

    const isReadOnly = !!agent?.isSystem
    // An own agent saves every edit to a draft; Commit makes it the next version.
    const editable = !isNew && !!agent && !isReadOnly
    // The saved draft the editor opens on; null opens the published agent.
    const [openDraft, setOpenDraft] = useState<AgentGraph | null>(null)
    // The draft's category; null is the published agent's.
    const [draftCategoryChoice, setDraftCategoryChoice] = useState<AgentCategory | null>(null)
    // The version a saved draft started from; null when it's the published one.
    const [draftBase, setDraftBase] = useState<number | null>(null)
    const [committing, setCommitting] = useState(false)
    // The agent as edited so far, saved or not.
    const [draft, setDraft] = useState<AgentGraph | null>(null)
    const publishedCategory = agent ? agentCategory(agent) : newAgentCategory
    // The category picked for the agent. A Coding agent step overrides it with Code, so removing the
    // last one brings it back.
    const pickedCategory = agent ? pickedCategoryOf(draftCategoryChoice, agent) : newAgentCategory
    const hasCodingStep = hasCodingAgentStep(draft ?? openDraft ?? agent ?? { nodes: [] })
    const draftCategory: AgentCategory = hasCodingStep || needsAccount ? 'CODE' : pickedCategory
    const categoryRef = useRef({ draft: draftCategory, published: publishedCategory, picked: pickedCategory })
    categoryRef.current = { draft: draftCategory, published: publishedCategory, picked: pickedCategory }
    const autosave = useDraftAutosave<AgentSnapshot>({
        type: 'agents',
        id: editable && agent ? agent.graphId : null,
        getToken: getAccessTokenSilently,
        matchesPublished: () => !dirtyRef.current && categoryRef.current.draft === categoryRef.current.published,
    })

    // A new agent asks before leaving unsaved steps; an existing one's draft is saved first.
    const leave = useCallback((path: string) => {
        if (isNew) {
            if (dirtyRef.current && !window.confirm(t('agentsPage.graphEditorPage.unsavedChangesWarning'))) return
            navigate(path)
            return
        }
        autosave.flush().catch(() => undefined).finally(() => navigate(path))
    }, [isNew, autosave, navigate, t])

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
        runsTitle: t('agentsPage.graphEditorPage.tryIt.runsTitle'),
        runsCount: t('agentsPage.graphEditorPage.tryIt.runsCount'),
        runName: t('agentsPage.graphEditorPage.tryIt.runNameRaw'),
        rowDone: t('agentsPage.graphEditorPage.tryIt.rowDone'),
        rowRunning: t('agentsPage.graphEditorPage.tryIt.rowRunning'),
        rowStopped: t('agentsPage.graphEditorPage.tryIt.rowStopped'),
        rowFailed: t('agentsPage.graphEditorPage.tryIt.rowFailed'),
        editedSince: t('agentsPage.graphEditorPage.tryIt.editedSince'),
        compare: t('agentsPage.graphEditorPage.tryIt.compare'),
        compareHint: t('agentsPage.graphEditorPage.tryIt.compareHint'),
        compareTicked: t('agentsPage.graphEditorPage.tryIt.compareTicked'),
        compareCancel: t('agentsPage.graphEditorPage.tryIt.cancel'),
        deleteRun: t('agentsPage.graphEditorPage.tryIt.deleteRun'),
        moreRuns: t('agentsPage.graphEditorPage.tryIt.moreRuns'),
        deleteAllConfirm: t('agentsPage.graphEditorPage.tryIt.deleteAllConfirm'),
        deleteAll: t('agentsPage.graphEditorPage.tryIt.deleteAll'),
        cancel: t('agentsPage.graphEditorPage.tryIt.cancel'),
    }), [t])
    const compareLabels = useMemo(() => ({
        sameQuestion: t('agentsPage.graphEditorPage.tryIt.sameQuestion'),
        question: t('agentsPage.graphEditorPage.tryIt.question'),
        response: t('agentsPage.graphEditorPage.tryIt.response'),
        didNotRun: t('agentsPage.graphEditorPage.tryIt.didNotRun'),
        noOutput: t('agentsPage.graphEditorPage.tryIt.noOutput'),
        wroteResponse: t('agentsPage.graphEditorPage.tryIt.wroteResponse'),
        cut: t('agentsPage.graphEditorPage.tryIt.cut'),
    }), [t])
    const publishedVersion = agent?.version ?? 1
    const versionLabel = useCallback((saved: SavedTestRun) => (saved.draft
        ? t('agentsPage.graphEditorPage.tryIt.draftFrom', { version: saved.version })
        : t('agentsPage.graphEditorPage.tryIt.versionN', { version: saved.version })), [t])
    // Each kept run says what ran it: the version (your draft, else a commit), the model and the cost.
    const tryItRuns = useMemo(() => testRuns.runs.map(run => (run.saved ? {
        ...run,
        detail: [versionLabel(run.saved), run.saved.model, run.saved.costUsd != null ? formatUsd(run.saved.costUsd) : null]
            .filter(Boolean).join(' · '),
        editedSince: run.saved.version !== publishedVersion,
    } : run)), [testRuns.runs, versionLabel, publishedVersion])
    const [compareIds, setCompareIds] = useState<[string, string] | null>(null)
    const startCompare = useCallback((ids: [string, string]) => {
        testRuns.showRun(null)
        setCompareIds(ids)
        testRuns.loadRuns(ids).catch(e => setErrorMessage(e instanceof Error ? e.message : String(e)))
    }, [testRuns])
    const compareRuns = compareIds?.map(id => testRuns.runs.find(r => r.id === id))
    const compare = compareRuns && compareRuns.every(Boolean) ? {
        runs: (compareRuns as AgentTestRun[]).map((run): CompareRun => {
            const saved = run.saved
            const tokens = (saved?.inputTokens ?? 0) + (saved?.outputTokens ?? 0)
            return {
                id: run.id,
                name: t('agentsPage.graphEditorPage.tryIt.runName', { n: run.number }),
                status: run.status,
                statusText: t(`agentsPage.graphEditorPage.tryIt.ended.${run.status}`),
                when: formatServerDateTime(new Date(run.startedAt).toISOString()),
                facts: [
                    saved ? t('agentsPage.graphEditorPage.tryIt.ofTheAgent', { version: versionLabel(saved) }) : null,
                    saved?.model ?? null,
                    formatDuration(run.durationMs) || null,
                    tokens ? t('agentsPage.graphEditorPage.tryIt.tokens', { count: tokens }) : null,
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
        labels: compareLabels,
    } : null
    const deleteRun = useCallback((id: string) => {
        if (compareIds?.includes(id)) setCompareIds(null)
        testRuns.deleteRun(id).catch(e => setErrorMessage(e instanceof Error ? e.message : String(e)))
    }, [testRuns, compareIds])
    const deleteAllRuns = useCallback(() => {
        setCompareIds(null)
        testRuns.deleteAll().catch(e => setErrorMessage(e instanceof Error ? e.message : String(e)))
    }, [testRuns])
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
                const [found, saved] = await Promise.all([
                    getAgent(token, graphId),
                    getDraft<AgentSnapshot>(token, 'agents', graphId).catch(() => null),
                ])
                if (!cancelled) {
                    if (!cached || JSON.stringify(cached) !== JSON.stringify(found)) setAgent(found)
                    const snapshot = saved?.draft && saved.snapshot ? saved.snapshot : null
                    setOpenDraft(snapshot ? graphOfSnapshot(snapshot, found) : null)
                    setDraftCategoryChoice(snapshot?.category ?? null)
                    setDraftBase(snapshot ? saved?.draft?.baseVersion ?? null : null)
                    autosave.reset({
                        baseVersion: saved?.draft?.baseVersion ?? found.version ?? 1,
                        rev: saved?.draft?.rev ?? null,
                        snapshot: snapshot ?? undefined,
                    })
                    setLoadError(null)
                }
            } catch (err: any) {
                if (!cancelled && !cached) setLoadError(err?.message ?? t('agentsPage.graphEditorPage.loadFailed'))
            }
        }
        load()
        return () => { cancelled = true }
        // eslint-disable-next-line react-hooks/exhaustive-deps -- autosave.reset is stable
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

    // The agent's name as edited so far, so a rename shows in the tab before it's saved.
    useDocumentTitle([draft?.name ?? agent?.name, t('agentsPage.agentsPage.title')])
    // Every edit of an own agent saves to its draft a moment later.
    const scheduleDraft = autosave.schedule
    useEffect(() => {
        if (editable && draft) scheduleDraft(snapshotOf(draft, draftCategory))
    }, [editable, draft, draftCategory, scheduleDraft])
    // The draft's check, a moment after each edit: before a save, a new agent's steps and a new step
    // still list what earlier steps write.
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
            if (!agentRef.current && dirtyRef.current && !window.confirm(t('agentsPage.graphEditorPage.unsavedChangesWarning'))) return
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

    // Load instructions (instruction picker) for each agent opened here: an
    // import can add instructions.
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
            await loadInstructions()
        }
        load().catch(err => console.error('Failed to load editor data', err))
        return () => { cancelled = true }
    }, [isDesktop, getAccessTokenSilently, graphId])

    // Unsaved-changes guards. A page unload asks while an edit hasn't reached
    // the server (a new agent's steps, or a draft save still on the way);
    // browser back asks only for a new agent, an existing one's draft is kept.
    const hasUnsaved = useRef<() => boolean>(() => false)
    hasUnsaved.current = () => (isNew ? dirtyRef.current : autosave.unsaved())
    useEffect(() => {
        const handleBeforeUnload = (e: BeforeUnloadEvent) => {
            if (!hasUnsaved.current()) return
            e.preventDefault()
            e.returnValue = ''
        }
        window.addEventListener('beforeunload', handleBeforeUnload)
        return () => window.removeEventListener('beforeunload', handleBeforeUnload)
    }, [])
    useEffect(() => {
        if (!isNew || !dirty) return
        const handlePopState = () => {
            if (!window.confirm(t('agentsPage.graphEditorPage.unsavedChangesWarning'))) {
                window.history.forward()
            }
        }
        window.addEventListener('popstate', handlePopState)
        return () => window.removeEventListener('popstate', handlePopState)
    }, [isNew, dirty, t])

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
                    category: hasCodingAgentStep(emitted) ? 'CODE' : newAgentCategory,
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

    // A new agent's category goes with its creation; an existing one's into its draft. Code is never
    // a pick: it comes with a Coding agent step.
    const handleCategoryChange = useCallback((value: AgentCategory) => {
        if (value === 'CODE') return
        if (!agent) setNewAgentCategory(value)
        else setDraftCategoryChoice(value)
    }, [agent])

    // Commit saves what's waiting, then makes the draft the next version.
    const handleCommit = useCallback(async (emitted: AgentGraph, message: string) => {
        if (!agent) return
        setErrorMessage(null)
        setCommitting(true)
        try {
            autosave.schedule(snapshotOf(emitted, hasCodingAgentStep(emitted) ? 'CODE' : categoryRef.current.picked))
            const rev = await autosave.flush()
            if (rev == null) throw new Error(t('agentsPage.graphEditorPage.nothingToCommit'))
            const token = await getAccessTokenSilently()
            await commitDraft(token, 'agents', agent.graphId, { rev, ...(message ? { message } : {}) })
            const fresh = await getAgent(token, agent.graphId)
            applyAgentToCaches(fresh)
            autosave.reset({ baseVersion: fresh.version ?? 1, rev: null })
            dirtyRef.current = false
            setDirty(false)
            setOpenDraft(null)
            setDraftCategoryChoice(null)
            setDraftBase(null)
            setAgent(fresh)
        } catch (err: any) {
            setErrorMessage(err?.message ?? t('agentsPage.graphEditorPage.commitFailed'))
        } finally {
            setCommitting(false)
        }
    }, [agent, autosave, getAccessTokenSilently, t])

    // A draft from before the latest commit can't be committed: restore or discard it in History.
    const staleDraftFrom = editable && draftBase != null && agent?.version != null && draftBase < agent.version
        ? draftBase : null
    const staleDraftMessage = staleDraftFrom != null
        ? t('serverMessages.VERSION_CHANGED_SINCE_DRAFT', { base: staleDraftFrom, current: agent?.version })
        : null

    // Try it runs the draft, so what's waiting is saved first.
    const runTryIt = useCallback(async () => {
        if (editable) {
            try {
                await autosave.flush()
            } catch (err: any) {
                setErrorMessage(err?.message ?? t('agentsPage.graphEditorPage.commitFailed'))
                return
            }
        }
        testRuns.run()
    }, [editable, autosave, testRuns, t])

    const handleDirtyChange = useCallback((value: boolean) => {
        dirtyRef.current = value
        setDirty(value)
    }, [])

    const categoryLabel = useCallback(
        (c: AgentCategory) => t(`agentsPage.categories.${c === 'TITLE_CREATOR' ? 'titleCreator' : c.toLowerCase()}`),
        [t],
    )

    // With a Coding agent step, or without the account, the select holds Code alone, so it can't change; otherwise Code isn't offered.
    const categoryOptions = useMemo(
        () => (hasCodingStep || needsAccount ? (['CODE'] as AgentCategory[]) : AGENT_CATEGORIES.filter(c => c !== 'CODE'))
            .map(c => ({ value: c, label: categoryLabel(c) })),
        [hasCodingStep, needsAccount, categoryLabel],
    )

    // Without the account the palette offers the Coding agent step alone; the other kinds stay listed, with what they wait for.
    const stepChoices = useMemo<StepChoice[] | undefined>(() => {
        if (!needsAccount) return undefined
        const signIn = hostIdentity?.mode === 'local'
        const badge = t(signIn ? 'sidebar.agentPickerWidget.signInBadge' : 'sidebar.agentPickerWidget.offlineBadge')
        const hint = t(signIn ? 'agentsPage.graphEditorPage.stepNeedsSignIn' : 'agentsPage.graphEditorPage.stepNeedsServer')
        return DEFAULT_STEP_CHOICES.map(choice => (choice.nodeType === CODING_AGENT_NODE_TYPE
            ? choice
            : { ...choice, disabled: true, label: `${choice.label} · ${badge}`, description: hint }))
    }, [needsAccount, hostIdentity, t])

    // In the Mac app, a Coding agent step's Model lists what each CLI on this Mac lists (UA-561),
    // starting from the lists read last so a reopened editor doesn't flash the built-in ones.
    const [codingModels, setCodingModels] = useState<CodingAgentModels | null>(() => (codingModelsSource() ? lastCodingModels : null))
    useEffect(() => {
        const read = codingModelsSource()
        if (!read) return
        let live = true
        read().then(models => {
            lastCodingModels = models
            if (live) setCodingModels(models)
        }).catch(() => undefined)
        return () => { live = false }
    }, [])
    const nodeTypes = useMemo(() => codingAgentNodeTypes(codingModels), [codingModels])

    // The Mac's folder picker fills a Coding agent step's workspace: the step without one, else the first.
    const chooseFolder = folderChooser()
    const currentGraph = draft ?? openDraft ?? graph
    const workspaceOf = (node: { config: string }): string => {
        try {
            const workspace = (JSON.parse(node.config || '{}') as { workspace?: unknown }).workspace
            return typeof workspace === 'string' ? workspace.trim() : ''
        } catch {
            return ''
        }
    }
    const codingSteps = currentGraph?.nodes.filter(n => n.nodeType === CODING_AGENT_NODE_TYPE) ?? []
    const folderStep = codingSteps.find(n => !workspaceOf(n)) ?? codingSteps[0] ?? null
    const pickFolder = useCallback(async () => {
        if (!chooseFolder || !currentGraph || !folderStep) return
        const picked = await chooseFolder()
        if (!picked) return
        const next: AgentGraph = {
            ...currentGraph,
            nodes: currentGraph.nodes.map(n => (n.nodeId === folderStep.nodeId
                ? { ...n, config: JSON.stringify({ ...(JSON.parse(n.config || '{}') as Record<string, unknown>), workspace: picked.name }) }
                : n)),
        }
        setOpenDraft(next)
        setDraft(next)
        handleDirtyChange(true)
        if (editable) autosave.schedule(snapshotOf(next, 'CODE'))
    }, [chooseFolder, currentGraph, folderStep, editable, autosave, handleDirtyChange])
    const folderBar = chooseFolder && folderStep && !isReadOnly ? (
        <div className={styles.folderBar} data-testid="graph-editor-folder-bar">
            <span className={styles.folderLabel}>{t('agentsPage.graphEditorPage.workspaceFolder')}</span>
            <span className={styles.folderName} data-testid="graph-editor-workspace">
                {workspaceOf(folderStep) || t('agentsPage.graphEditorPage.noWorkspaceYet')}
            </span>
            <PillButton
                size="sm"
                variant="secondary"
                label={t('agentsPage.graphEditorPage.chooseFolder')}
                onClick={() => { void pickFolder() }}
                data-testid="graph-editor-choose-folder"
            />
        </div>
    ) : undefined

    // A saved agent is listed under its published category; a new one under the one it will get.
    const crumbCategory = agent ? agentCategory(agent) : draftCategory
    const breadcrumbs = useMemo(() => [
        { label: t('agentsPage.agentsPage.title'), onClick: () => leave('/agents') },
        { label: categoryLabel(crumbCategory), onClick: () => leave(`/agents?category=${crumbCategory}`) },
    ], [crumbCategory, categoryLabel, leave, t])

    const handleRequestCreateInstruction = useCallback(() => {
        window.open('/instructions', '_blank')
    }, [])

    // The list holds each instruction's latest version; a step pinned to an older one shows that
    // version's text, fetched once.
    const stepGraph = draft ?? openDraft ?? agent
    useEffect(() => {
        if (!stepGraph || instructions.length === 0) return
        const missing = pinnedInstructionVersions(stepGraph.nodes ?? []).filter(([id, version]) => {
            const option = instructions.find(item => item.instructionId === id)
            return option && option.versionTexts?.[version] === undefined
        })
        if (missing.length === 0) return
        let cancelled = false
        const load = async () => {
            const token = await getAccessTokenSilently()
            const loaded = await Promise.all(missing.map(([id, version]) =>
                getInstructionVersion(token, id, version).then(found => [id, version, found.instruction] as const, () => null)))
            const texts = loaded.filter((item): item is readonly [string, number, string] => item !== null)
            if (cancelled || texts.length === 0) return
            setInstructions(current => current.map(option => {
                const own = texts.filter(([id]) => id === option.instructionId)
                if (own.length === 0) return option
                return { ...option, versionTexts: { ...option.versionTexts, ...Object.fromEntries(own.map(([, version, text]) => [version, text])) } }
            }))
        }
        load().catch(err => console.error('Failed to load pinned instruction versions', err))
        return () => { cancelled = true }
    }, [stepGraph, instructions, getAccessTokenSilently])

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
                        category={draftCategory}
                        categoryOptions={isReadOnly ? undefined : categoryOptions}
                        onCategoryChange={value => handleCategoryChange(value as AgentCategory)}
                        instructions={instructions}
                        conditionOptions={conditionOptions}
                        vendors={vendors}
                        getModelsForVendor={getModelsForVendor}
                        nodeTypes={nodeTypes}
                        stepChoices={stepChoices}
                        banner={folderBar}
                        readOnly={isReadOnly}
                        saving={saving}
                        errorMessage={errorMessage ?? (autosave.status === 'failed' ? autosave.error : null) ?? staleDraftMessage}
                        onSave={handleSave}
                        draft={openDraft}
                        version={agent?.version ?? 1}
                        draftFrom={staleDraftFrom ?? undefined}
                        draftStatus={editable ? autosave.status : null}
                        onCommit={editable ? handleCommit : undefined}
                        committing={committing}
                        otherChanges={editable && draftCategory !== publishedCategory}
                        onShowHistory={agent && !isNew ? () => leave(`/agents/${agent.graphId}/history`) : undefined}
                        onDirtyChange={handleDirtyChange}
                        onDraftChange={setDraft}
                        onRequestCreateInstruction={handleRequestCreateInstruction}
                        instructionEditHref={instructionEditHref}
                        onRefreshInstructions={refreshInstructions}
                        readableKeys={readableKeys}
                        helperLibrary={helperLibrary}
                        ownTools={ownTools}
                        specApi={specApi}
                        tryIt={
                            <AgentTryIt
                                prompt={testRuns.prompt}
                                onPromptChange={testRuns.setPrompt}
                                onRun={runTryIt}
                                onStop={testRuns.stop}
                                runs={tryItRuns}
                                shownRunId={testRuns.shownRunId}
                                onShowRun={id => {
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
                                        onStop={testRuns.stop}
                                        showCall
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
                        onHideRun={() => testRuns.showRun(null)}
                        compare={compare}
                    />
                </div>
            )}
        </div>
    )
}
