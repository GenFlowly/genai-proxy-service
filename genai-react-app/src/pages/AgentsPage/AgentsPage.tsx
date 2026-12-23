import React, { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router'
import { useTranslation } from 'react-i18next'
import Navbar from '../../components/navbar/Navbar'
import MobileHeader from '../../components/widgets/MobileHeader/MobileHeader'
import { Chip, Grid, GridCol, Icon, Modal, PillButton, ScrollArea } from '@genflowly/component-library'
import type { SpecFormat, SpecIssue } from '@genflowly/component-library'
import styles from './AgentsPage.module.scss'
import { useLayout } from '../../context/LayoutContext'
import { useDocumentTitle } from '../../hooks/useDocumentTitle'
import { useResponsiveBreakpoints } from '../../hooks/useResponsiveBreakpoints'
import { useAuth } from '../../context/AuthContext'
import { useToast } from '../../context/ToastContext'
import { deleteAgent, forkAgent } from '../../services/agentsService'
import { requestTypesByAgent } from '../../services/requestAgentsService'
import { useCustomerAgents } from '../../hooks/queries/useCustomerAgents'
import { useRequestAgents } from '../../hooks/queries/useRequestAgents'
import { downloadSpec, exportAgentSpec, importAgentSpec } from '../../services/agentSpecService'
import { saveAIConfigPreferences } from '../../services/saveAIConfigService'
import { Agent, agentCategory } from '../../models/agents.models'
import { effectiveSpaceAgentId, spaceAgents } from '../../hooks/useSpaceAgents'
import { useAI } from '../../context/AIContext'
import { AGENT_EDITOR_MIN_WIDTH } from '../../constants/breakpoints'
import { ICONS } from '../../constants/icons'
import { CATEGORY_LABEL_KEYS, CategoryFilter, categoryFromParam } from './components/AgentsCategoryNav'
import AgentsMenuContent from './components/AgentsMenuContent'
import AgentTile, { AgentTileAction } from './components/AgentTile'
import AgentDetailsDock from './components/AgentDetailsDock'
import AgentsSidebar, { AgentsShowFilter, passesShow } from './components/AgentsSidebar'
import { AgentPath, agentPath } from './components/agentPath'
import AgentsNeedAccount from '../../components/common/AgentsNeedAccount/AgentsNeedAccount'
import { lacksAccount } from '../../utils/macBridge'
import { agentHome } from '../../utils/agentHome'

const SIDEBAR_EXPANDED_KEY = 'agentsSidebarExpanded'
const DOCK_EXPANDED_KEY = 'agentsDockExpanded'

function readFlag(key: string): boolean {
    try {
        return window.localStorage.getItem(key) !== 'false'
    } catch {
        return true
    }
}

function writeFlag(key: string, value: boolean): void {
    try {
        window.localStorage.setItem(key, String(value))
    } catch {
        // Private windows: the panel just opens again next time.
    }
}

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

interface DeleteState {
    agent: Agent
    deleting: boolean
    error: string | null
}

// ── AgentsPage ────────────────────────────────────────────────────────────────

export default function AgentsPage() {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const [params] = useSearchParams()
    const categoryParam = params.get('category')
    const { setLeftSidebarExpanded, setRightSidebarExpanded } = useLayout()
    const { getAccessTokenSilently, customerName, aiConfigPreferences, hostIdentity } = useAuth()
    // This Mac, or an account the server can't reach: Code agents are here, every other kind needs the account.
    const needsAccount = lacksAccount(hostIdentity)
    const { showToast } = useToast()
    const { isNarrow, width } = useResponsiveBreakpoints()
    const canChangeAgents = width >= AGENT_EDITOR_MIN_WIDTH
    useDocumentTitle([t('agentsPage.agentsPage.title')])

    // The cached list shows at once; each visit refreshes it in the background.
    const agentsQuery = useCustomerAgents({ refreshOnVisit: true })
    const agents = useMemo<Agent[]>(() => agentsQuery.data?.agents ?? [], [agentsQuery.data])
    const loading = !agentsQuery.data && !agentsQuery.isError
    const error = !agentsQuery.data && agentsQuery.isError
        ? agentsQuery.error?.message || t('agentsPage.agentsPage.loadFailed')
        : null
    const { data: requestAgents } = useRequestAgents()
    const usedForByAgent = useMemo(() => requestTypesByAgent(requestAgents?.entries ?? []), [requestAgents])
    const [category, setCategory] = useState<CategoryFilter>(() => (needsAccount && !categoryParam ? 'CODE' : categoryFromParam(categoryParam)))
    const [show, setShow] = useState<AgentsShowFilter>('all')
    const [query, setQuery] = useState('')
    const [selectedId, setSelectedId] = useState<string | null>(null)
    const [busy, setBusy] = useState(false)
    const [revealAgentId, setRevealAgentId] = useState<string | null>(null)
    const [sidebarExpanded, setSidebarExpanded] = useState(() => readFlag(SIDEBAR_EXPANDED_KEY))
    const [dockExpanded, setDockExpanded] = useState(() => readFlag(DOCK_EXPANDED_KEY))
    const [importIssues, setImportIssues] = useState<{ file: string; issues: SpecIssue[] } | null>(null)
    const [confirmDelete, setConfirmDelete] = useState<DeleteState | null>(null)
    const fileInput = useRef<HTMLInputElement>(null)
    const { selectedAgentId, setSelectedAgentId } = useAI()
    // The badge marks the agent Chat runs, so never a Code agent: those run on Build.
    const defaultId = useMemo(
        () => effectiveSpaceAgentId(spaceAgents(agents, 'chat'), 'chat', selectedAgentId),
        [agents, selectedAgentId]
    )

    const paths = useMemo(() => {
        const byId = new Map<string, AgentPath>()
        agents.forEach(agent => byId.set(agent.graphId, agentPath(agent, t)))
        return byId
    }, [agents, t])

    const inCategory = useMemo(
        () => agents.filter(a => agentCategory(a) === category),
        [agents, category]
    )
    const visibleAgents = useMemo(() => {
        const needle = query.trim().toLowerCase()
        return inCategory.filter(a => passesShow(a, show) && (!needle || a.name.toLowerCase().includes(needle)))
    }, [inCategory, show, query])

    const selected = agents.find(a => a.graphId === selectedId) ?? null

    useEffect(() => {
        setLeftSidebarExpanded(false)
        setRightSidebarExpanded(false)
    }, [setLeftSidebarExpanded, setRightSidebarExpanded])

    // A link to /agents?category=… opens on that category, also while the page is open. Only the
    // param counts: same-URL navigations that carry menu state leave the picked category alone.
    useEffect(() => {
        setCategory(needsAccount && !categoryParam ? 'CODE' : categoryFromParam(categoryParam))
    }, [categoryParam, needsAccount])

    const accountPanel = needsAccount && category !== 'CODE'

    // A tile picked from a menu: select it and bring it into view.
    useEffect(() => {
        if (!revealAgentId) return
        setRevealAgentId(null)
        document.querySelector(`[data-testid="agent-tile-${revealAgentId}"]`)
            ?.scrollIntoView?.({ behavior: 'smooth', block: 'center' })
    }, [revealAgentId])

    const revealAgent = (agent: Agent) => {
        setCategory(agentCategory(agent) as CategoryFilter)
        setShow('all')
        setQuery('')
        setSelectedId(agent.graphId)
        setRevealAgentId(agent.graphId)
    }

    const setSidebar = (value: boolean) => {
        setSidebarExpanded(value)
        writeFlag(SIDEBAR_EXPANDED_KEY, value)
    }

    const setDock = (value: boolean) => {
        setDockExpanded(value)
        writeFlag(DOCK_EXPANDED_KEY, value)
    }

    const openAgent = (agent: Agent, params?: string) =>
        navigate(`/agents/${agent.graphId}${params ? `?${params}` : ''}`)

    // A System agent or template becomes an editable copy, opened at once.
    const forkAndOpen = async (agent: Agent) => {
        setBusy(true)
        try {
            const token = await getAccessTokenSilently()
            const fork = await forkAgent(token, agent.graphId)
            navigate(`/agents/${fork.graphId}`)
        } catch (err) {
            console.error('Failed to fork agent:', err)
            showToast(t('agentsPage.agentCard.forkFailed'))
        } finally {
            setBusy(false)
        }
    }

    const runTileAction = (agent: Agent, action: AgentTileAction) => {
        if (action === 'edit') openAgent(agent)
        else forkAndOpen(agent)
    }

    const exportSpec = async (agent: Agent, format: SpecFormat) => {
        try {
            const text = await exportAgentSpec(await getAccessTokenSilently(), agent.graphId, format)
            downloadSpec(text, agent.name, format)
        } catch (err) {
            console.error('Failed to export agent:', err)
            showToast(t('agentsPage.detailsDock.exportFailed'))
        }
    }

    const importFile = async (file: File) => {
        try {
            const text = await readText(file)
            const format = /\.json$/i.test(file.name) ? 'json' : /\.ya?ml$/i.test(file.name) ? 'yaml' : undefined
            const result = await importAgentSpec(await getAccessTokenSilently(), text, format)
            if ('issues' in result) {
                setImportIssues({ file: file.name, issues: result.issues })
                return
            }
            navigate(`/agents/${result.agent.graphId}`)
        } catch (err) {
            console.error('Failed to import agent:', err)
            showToast(t('agentsPage.agentsPage.importFailed'))
        }
    }

    const removeAgent = async () => {
        if (!confirmDelete) return
        const { agent } = confirmDelete
        setConfirmDelete({ ...confirmDelete, deleting: true, error: null })
        try {
            const token = await getAccessTokenSilently()
            await deleteAgent(token, agent.graphId)
            setSelectedId(null)
            setConfirmDelete(null)
            // The agent picked for chat, here or on the account (another browser seeds
            // from it): every turn would name a deleted agent, so the pick goes and chat
            // falls back to the defaults.
            if (agent.graphId === selectedAgentId) setSelectedAgentId(null)
            if (agent.graphId === selectedAgentId || agent.graphId === aiConfigPreferences?.preferredAgentId) {
                saveAIConfigPreferences(token, { aiConfigPreferences: { preferredAgentId: '' } })
                    .catch(err => console.error('Failed to clear the agent preference:', err))
            }
        } catch (err: any) {
            setConfirmDelete({ agent, deleting: false, error: err?.message ?? t('agentsPage.detailsDock.deleteFailed') })
        }
    }

    const createdBy = (agent: Agent) =>
        agent.isSystem
            ? t('agentsPage.agentTile.createdBySystem')
            : customerName || t('agentsPage.agentTile.createdByYou')

    const tiles = (
        <Grid gap="md" data-testid="agents-grid">
            {visibleAgents.map(agent => (
                <GridCol key={agent.graphId} span={12} md={6} lg={4}>
                    <AgentTile
                        agent={agent}
                        path={paths.get(agent.graphId)!}
                        isDefault={agent.graphId === defaultId}
                        createdBy={createdBy(agent)}
                        selected={!isNarrow && agent.graphId === selectedId}
                        onSelect={() => (isNarrow ? openAgent(agent) : setSelectedId(agent.graphId))}
                        onOpenStep={canChangeAgents ? stepId => openAgent(agent, `step=${encodeURIComponent(stepId)}`) : undefined}
                        onAction={canChangeAgents ? action => runTileAction(agent, action) : undefined}
                        actionBusy={busy}
                        home={agentHome(agent, hostIdentity)}
                    />
                </GridCol>
            ))}
        </Grid>
    )

    const body = (
        <>
            {loading && (
                <div className={styles.stateContainer}>
                    <div className={styles.spinner} aria-label={t('agentsPage.agentsPage.loadingAriaLabel')} />
                    <p className={styles.stateText}>{t('agentsPage.agentsPage.loading')}</p>
                </div>
            )}

            {!loading && error && (
                <div className={styles.stateContainer}>
                    <div className={styles.errorIcon}>⚠️</div>
                    <p className={styles.stateText}>{error}</p>
                    <button className={styles.retryBtn} onClick={() => void agentsQuery.refetch()} type="button">{t('agentsPage.agentsPage.retry')}</button>
                </div>
            )}

            {!loading && !error && accountPanel && (
                <div className={styles.stateContainer}>
                    <AgentsNeedAccount />
                </div>
            )}

            {!loading && !error && !accountPanel && agents.length === 0 && (
                <div className={styles.stateContainer}>
                    <div className={styles.emptyIcon}>🤖</div>
                    <p className={styles.stateText}>{t('agentsPage.agentsPage.emptyTitle')}</p>
                    <p className={styles.stateSubText}>{t('agentsPage.agentsPage.emptySubtitle')}</p>
                </div>
            )}

            {!loading && !error && !accountPanel && agents.length > 0 && (
                visibleAgents.length === 0 ? (
                    <div className={styles.stateContainer}>
                        <div className={styles.emptyIcon}>🤖</div>
                        <p className={styles.stateText}>
                            {query.trim()
                                ? t('agentsPage.agentsPage.noSearchMatchesTitle', { query: query.trim() })
                                : t('agentsPage.agentsPage.noMatchesTitle')}
                        </p>
                        <p className={styles.stateSubText}>{t('agentsPage.agentsPage.noMatchesSubtitle')}</p>
                    </div>
                ) : tiles
            )}
        </>
    )

    const importDialog = (
        <Modal
            isOpen={importIssues != null}
            onClose={() => setImportIssues(null)}
            title={importIssues ? t('agentsPage.agentsPage.importIssuesTitle', { file: importIssues.file }) : ''}
            maxWidth="32rem"
        >
            <div className={styles.dialogBody} data-testid="agents-import-issues">
                <p className={styles.dialogText}>{t('agentsPage.agentsPage.importIssuesBody')}</p>
                <ul className={styles.issueList}>
                    {importIssues?.issues.map((issue, i) => (
                        <li key={i} className={styles.issue}>
                            {(issue.line != null || issue.stepId) && (
                                <span className={styles.issueWhere}>
                                    {[issue.line != null ? t('agentsPage.agentsPage.importIssueLine', { line: issue.line }) : null, issue.stepId]
                                        .filter(Boolean)
                                        .join(' · ')}
                                </span>
                            )}
                            <span>{issue.message}</span>
                        </li>
                    ))}
                </ul>
                <div className={styles.dialogActions}>
                    <PillButton
                        variant="secondary"
                        label={t('agentsPage.agentsPage.importIssuesClose')}
                        onClick={() => setImportIssues(null)}
                        data-testid="agents-import-issues-close"
                    />
                </div>
            </div>
        </Modal>
    )

    const deleteDialog = (
        <Modal
            isOpen={confirmDelete != null}
            onClose={() => { if (!confirmDelete?.deleting) setConfirmDelete(null) }}
            title={confirmDelete ? t('agentsPage.detailsDock.deleteTitle', { name: confirmDelete.agent.name }) : ''}
            maxWidth="26rem"
        >
            <div className={styles.dialogBody} data-testid="agents-delete-confirm">
                <p className={styles.dialogText}>{t('agentsPage.detailsDock.deleteMessage')}</p>
                {confirmDelete?.error && <p className={styles.dialogError} role="alert">{confirmDelete.error}</p>}
                <div className={styles.dialogActions}>
                    <PillButton
                        variant="secondary"
                        label={t('agentsPage.detailsDock.cancel')}
                        onClick={() => setConfirmDelete(null)}
                        disabled={confirmDelete?.deleting}
                    />
                    <PillButton
                        variant="danger"
                        label={confirmDelete?.deleting ? t('agentsPage.detailsDock.deleting') : t('agentsPage.detailsDock.deleteConfirm')}
                        onClick={removeAgent}
                        disabled={confirmDelete?.deleting}
                        data-testid="agents-delete-confirm-button"
                    />
                </div>
            </div>
        </Modal>
    )

    if (isNarrow) {
        return (
            <div className={styles.page}>
                {/* A transparent overlay header floats over the full-screen tiles;
                    categories and Create agent live in its menu */}
                <MobileHeader
                    title={t('agentsPage.agentsPage.title')}
                    menuItems={canChangeAgents ? [
                        {
                            label: t('agentsPage.agentsPage.createAgent'),
                            onClick: () => navigate('/agents/new'),
                            'data-testid': 'create-agent-button',
                        },
                    ] : undefined}
                    menuTitle={t('agentsPage.categories.sectionLabel')}
                    menuAction={canChangeAgents ? {
                        label: t('agentsPage.agentsPage.createAgent'),
                        icon: ICONS.COMPOSE,
                        onClick: () => navigate('/agents/new'),
                        'data-testid': 'menu-create-agent-button',
                    } : undefined}
                    menuContent={(
                        <AgentsMenuContent
                            agents={agents}
                            loading={loading}
                            category={category}
                            ownership={show === 'mine' ? 'mine' : 'all'}
                            onCategoryChange={setCategory}
                            onOwnershipChange={value => setShow(value)}
                            onAgentSelect={agent => {
                                revealAgent(agent)
                                setLeftSidebarExpanded(false)
                            }}
                        />
                    )}
                />
                <ScrollArea className={styles.narrowMain}>{body}</ScrollArea>
            </div>
        )
    }

    return (
        <div className={styles.page}>
            <Navbar />
            <div className={styles.layout}>
                <AgentsSidebar
                    agents={agents}
                    usedForByAgent={usedForByAgent}
                    loading={loading}
                    expanded={sidebarExpanded}
                    onExpandedChange={setSidebar}
                    category={category}
                    onCategoryChange={value => {
                        setCategory(value)
                        setSelectedId(null)
                    }}
                    show={show}
                    onShowChange={setShow}
                    query={query}
                    onQueryChange={setQuery}
                    onAgentSelect={revealAgent}
                    onCreate={canChangeAgents ? () => navigate('/agents/new') : undefined}
                />

                <main className={styles.main} data-testid="agents-main">
                    <nav className={styles.subBar} aria-label={t('agentsPage.agentsPage.breadcrumbLabel')} data-testid="agents-sub-bar">
                        <span className={styles.subBarTitle}>{t('agentsPage.agentsPage.title')}</span>
                        <Icon src={ICONS.ALT_ARROW_RIGHT} size={12} className={styles.subBarSeparator} />
                        <span className={styles.subBarCrumb}>{t(CATEGORY_LABEL_KEYS[category])}</span>
                        <Icon src={ICONS.ALT_ARROW_RIGHT} size={12} className={styles.subBarSeparator} />
                        <span className={styles.subBarCount} data-testid="agents-count">
                            {t('agentsPage.agentsPage.count', { n: visibleAgents.length, total: agents.length })}
                        </span>
                        <span className={styles.subBarSpacer} />
                        <Chip
                            label={t('agentsPage.filters.allAgents')}
                            selected={show === 'all'}
                            onClick={() => setShow('all')}
                            data-testid="agents-filter-all"
                        />
                        <Chip
                            label={t('agentsPage.filters.createdByMe')}
                            selected={show === 'mine'}
                            onClick={() => setShow('mine')}
                            data-testid="agents-filter-mine"
                        />
                        {canChangeAgents && (
                            <>
                                <span className={styles.subBarDivider} aria-hidden="true" />
                                <PillButton
                                    size="sm"
                                    variant="secondary"
                                    label={t('agentsPage.agentsPage.import')}
                                    aria-label={t('agentsPage.agentsPage.importAriaLabel')}
                                    className={styles.compactButton}
                                    onClick={() => fileInput.current?.click()}
                                    data-testid="agents-import"
                                />
                                <input
                                    ref={fileInput}
                                    type="file"
                                    accept=".yaml,.yml,.json,application/json,application/yaml,text/yaml"
                                    hidden
                                    onChange={e => {
                                        const file = e.target.files?.[0]
                                        e.target.value = ''
                                        if (file) importFile(file)
                                    }}
                                    data-testid="agents-import-input"
                                />
                            </>
                        )}
                    </nav>
                    <ScrollArea className={styles.scroll}>
                        <div className={styles.content}>{body}</div>
                    </ScrollArea>
                </main>

                <AgentDetailsDock
                    agent={selected}
                    path={selected ? paths.get(selected.graphId) ?? null : null}
                    busy={busy}
                    expanded={dockExpanded}
                    onExpandedChange={setDock}
                    actions={selected && canChangeAgents ? {
                        openInEditor: () => openAgent(selected),
                        tryIt: () => openAgent(selected, 'tryIt=1'),
                        fork: () => forkAndOpen(selected),
                        exportSpec: format => exportSpec(selected, format),
                        // A Code agent is never the chat default, so a stored default flag doesn't keep it.
                        remove: selected.isSystem || (selected.isDefault && agentCategory(selected) !== 'CODE')
                            ? undefined
                            : () => setConfirmDelete({ agent: selected, deleting: false, error: null }),
                    } : null}
                />
            </div>
            {importDialog}
            {deleteDialog}
        </div>
    )
}
