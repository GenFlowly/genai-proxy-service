import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useNavigate } from 'react-router'
import {
    Modal,
    PillButton,
    SettingsCard,
    SettingsRow,
    StatusPill,
    ToggleRow,
    formatServerDateOnly,
    formatServerDateTime,
} from '@genflowly/component-library'
import { ICONS } from '../../../../constants/icons'
import { useAuth } from '../../../../context/AuthContext'
import { useToast } from '../../../../context/ToastContext'
import { Connector, addLocalMcpServer, listConnectors } from '../../../../services/connectorsService'
import {
    MacAgentDataBridge,
    MacAgentDataSource,
    MacAgentDataSummary,
    MacImportProgress,
    MacImportStatus,
    MacMcpProposal,
    MacRemovalPlan,
    MacRemovalResult,
    MacTerminalSwitchState,
    MacVendor,
    agentDataBridge,
} from '../../../../utils/macBridge'
import { SettingsFrame } from '../SettingsFrame'
import { useSettingsShell } from '../../SettingsShellContext'
import { CountPills, MacUpdateNotice, byVendorOrder, hasAny, vendorLabel } from './agentDataShared'
import styles from './MacAppPages.module.scss'

/** How often the page asks the Mac app how a running import goes. */
const POLL_MS = 500

/** Where a server found at an address is added: the Connectors page, with its add form filled in. */
const CONNECTORS_PATH = '/settings/connectors/connectors'

/** How many paths the removal dialog lists per kind, and how many of the files that stay it shows at first. */
const EXAMPLE_PATHS = 5
const SHORT_LIST = 5

const formatBytes = (bytes: number): string => {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
    if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`
    return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

const sameName = (a: string, b: string): boolean => a.trim().toLowerCase() === b.trim().toLowerCase()

/** The shell file as people write it: `~/.zshrc` for /Users/someone/.zshrc. */
const shellFileLabel = (shellFile: string): string => `~/${shellFile.split('/').filter(Boolean).pop() ?? shellFile}`

/** The plan's files by kind, in the order the kinds first appear. */
const byKind = (plan: MacRemovalPlan): [string, MacRemovalPlan['goes']][] => {
    const groups = new Map<string, MacRemovalPlan['goes']>()
    for (const file of plan.goes) groups.set(file.kind, [...(groups.get(file.kind) ?? []), file])
    return Array.from(groups.entries())
}

/** The Remove the originals dialog: the vendor, its plan once made, and what moving it came to. */
interface OriginalsDialog {
    vendor: MacVendor
    plan: MacRemovalPlan | null
    result: MacRemovalResult | null
}

/**
 * Mac app › Agent data: what the coding agents on this Mac keep, an import of
 * it into the Mac app's agent data folder, and what the last import brought.
 * Everything here lives on the Mac, so it is read and changed through the
 * Mac app's bridge; an import runs in the Mac app and this page watches it.
 */
export function AgentDataSettings(): React.ReactElement {
    const { t } = useTranslation()
    const navigate = useNavigate()
    const { customerId, getAccessTokenSilently, isAuthenticated } = useAuth()
    const { showToast } = useToast()
    const { narrow } = useSettingsShell()
    const bridge = agentDataBridge()

    const [sources, setSources] = useState<MacAgentDataSource[]>([])
    const [summary, setSummary] = useState<MacAgentDataSummary | null>(null)
    const [status, setStatus] = useState<MacImportStatus | null>(null)
    const [proposals, setProposals] = useState<MacMcpProposal[]>([])
    const [connectors, setConnectors] = useState<Connector[]>([])
    const [loading, setLoading] = useState(true)
    const [failed, setFailed] = useState(false)
    // An import, cancel or reveal call in flight
    const [busy, setBusy] = useState(false)
    // The vendor whose imports are up for removal, and whether that runs
    const [removing, setRemoving] = useState<MacVendor | null>(null)
    const [removeBusy, setRemoveBusy] = useState(false)
    const [errorsOpenFor, setErrorsOpenFor] = useState<MacVendor | null>(null)
    const [originals, setOriginals] = useState<OriginalsDialog | null>(null)
    const [originalsBusy, setOriginalsBusy] = useState(false)
    const [staysOpen, setStaysOpen] = useState(false)
    const [failedOpen, setFailedOpen] = useState(false)
    // The MCP server proposal being added to the account
    const [addingId, setAddingId] = useState<string | null>(null)
    // The Terminal switch: null in a Mac app without it
    const [terminal, setTerminal] = useState<MacTerminalSwitchState | null>(null)
    const [terminalDialog, setTerminalDialog] = useState(false)
    // setTerminalSwitch(true) copies the tools' folders, which can take a while
    const [copying, setCopying] = useState(false)
    const [terminalBusy, setTerminalBusy] = useState(false)
    // Offered once an import finished on a Mac that had none when the page loaded; put away, it stays away for the page session
    const [nextStep, setNextStep] = useState<'none' | 'shown' | 'dismissed'>('none')
    const hadImportsAtLoad = useRef<boolean | null>(null)

    const readData = useCallback(async (mac: MacAgentDataBridge) => {
        const [found, folder, servers] = await Promise.all([mac.agentDataSources(), mac.agentDataSummary(), mac.mcpProposals()])
        setSources([...found].sort(byVendorOrder))
        setSummary(folder)
        setProposals(servers)
    }, [])

    const importEnded = useCallback((ended: MacImportStatus) => {
        if (hadImportsAtLoad.current === false && ended.lastSummaries.length > 0) {
            setNextStep(state => (state === 'dismissed' ? state : 'shown'))
        }
    }, [])

    // The account's connectors, for telling a proposal that is already there; the page works without them
    const loadConnectors = useCallback(async () => {
        if (!isAuthenticated || !customerId) return
        try {
            const token = await getAccessTokenSilently()
            setConnectors((await listConnectors(token)).connectors)
        } catch (error) {
            console.error(error)
        }
    }, [isAuthenticated, customerId, getAccessTokenSilently])

    const load = useCallback(async () => {
        if (!bridge) return
        try {
            setFailed(false)
            const [, current, switchState] = await Promise.all([
                readData(bridge),
                bridge.importStatus(),
                bridge.terminalSwitch?.() ?? null,
                loadConnectors(),
            ])
            setStatus(current)
            setTerminal(switchState)
            if (hadImportsAtLoad.current == null) hadImportsAtLoad.current = current.lastSummaries.length > 0
        } catch (error) {
            console.error(error)
            setFailed(true)
        } finally {
            setLoading(false)
        }
    }, [bridge, readData, loadConnectors])

    useEffect(() => {
        void load()
    }, [load])

    const running = status?.running ?? false

    useEffect(() => {
        if (!bridge || !running) return
        const timer = setInterval(async () => {
            try {
                const next = await bridge.importStatus()
                setStatus(next)
                if (!next.running) {
                    await readData(bridge)
                    importEnded(next)
                }
            } catch (error) {
                console.error(error)
            }
        }, POLL_MS)
        return () => clearInterval(timer)
    }, [bridge, running, readData, importEnded])

    const call = async (action: (mac: MacAgentDataBridge) => Promise<void>) => {
        if (!bridge) return
        setBusy(true)
        try {
            await action(bridge)
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.agentData.errorToast'))
        } finally {
            setBusy(false)
        }
    }

    const startImport = (vendors: MacVendor[]) => call(async mac => {
        await mac.importAgentData(vendors)
        const next = await mac.importStatus()
        setStatus(next)
        if (!next.running) {
            await readData(mac)
            importEnded(next)
        }
    })

    const cancel = () => call(async mac => {
        await mac.cancelImport()
        setStatus(await mac.importStatus())
    })

    const reveal = () => call(mac => mac.revealAgentData())

    /** Runs one Terminal switch call and keeps what it reports; the standard toast on failure. */
    const updateSwitch = async (
        run: (mac: MacAgentDataBridge) => Promise<MacTerminalSwitchState> | undefined,
        setBusyFlag: (busy: boolean) => void,
        then?: () => void
    ) => {
        if (!bridge) return
        setBusyFlag(true)
        try {
            const next = await run(bridge)
            if (next) {
                setTerminal(next)
                then?.()
            }
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.agentData.errorToast'))
        } finally {
            setBusyFlag(false)
        }
    }

    const turnTerminalOn = () => {
        setTerminalDialog(false)
        void updateSwitch(mac => mac.setTerminalSwitch?.(true), setCopying)
    }

    const turnTerminalOff = () => updateSwitch(
        mac => mac.setTerminalSwitch?.(false),
        setTerminalBusy,
        () => showToast(t('settingsPage.agentData.terminalOffToast'))
    )

    const addToShell = () => updateSwitch(mac => mac.addTerminalSwitchToShell?.(), setTerminalBusy)

    const removeFromShell = () => updateSwitch(mac => mac.removeTerminalSwitchFromShell?.(), setTerminalBusy)

    const copyLines = async () => {
        if (!terminal) return
        try {
            await navigator.clipboard.writeText(terminal.lines.join('\n'))
            showToast(t('settingsPage.agentData.terminalCopiedToast'))
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.agentData.terminalCopyFailedToast'))
        }
    }

    const remove = async () => {
        if (!bridge || !removing) return
        const vendor = removing
        setRemoveBusy(true)
        try {
            await bridge.removeImported(vendor)
            showToast(t('settingsPage.agentData.removedToast', { vendor: vendorLabel(t, vendor) }))
            setRemoving(null)
            await readData(bridge)
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.agentData.errorToast'))
        } finally {
            setRemoveBusy(false)
        }
    }

    const openOriginals = async (vendor: MacVendor) => {
        if (!bridge) return
        setStaysOpen(false)
        setFailedOpen(false)
        setOriginals({ vendor, plan: null, result: null })
        try {
            const plan = await bridge.planRemoveOriginals(vendor)
            setOriginals({ vendor, plan, result: null })
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.agentData.errorToast'))
            setOriginals(null)
        }
    }

    const trashOriginals = async () => {
        if (!bridge || !originals?.plan) return
        const { vendor, plan } = originals
        setOriginalsBusy(true)
        try {
            const result = await bridge.removeOriginals(vendor, plan.id)
            const moved = t('settingsPage.agentData.trashedToast', { count: result.trashed })
            if (result.failed.length > 0) {
                showToast(`${moved} ${t('settingsPage.agentData.originalsFailed', { count: result.failed.length })}.`)
                setOriginals({ vendor, plan, result })
            } else {
                showToast(moved)
                setOriginals(null)
            }
            await readData(bridge)
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.agentData.errorToast'))
        } finally {
            setOriginalsBusy(false)
        }
    }

    /** The connector or local server a proposal already is in the account, by the Mac app's match or by name. */
    const adoptedAs = (proposal: MacMcpProposal): string | undefined => proposal.adoptedAs
        ?? connectors.find(connector => (connector.kind === 'mcp' || connector.kind === 'local') && sameName(connector.label, proposal.name))?.id

    const adopt = async (proposal: MacMcpProposal) => {
        if (proposal.url) {
            const query = new URLSearchParams({ addMcp: proposal.url, name: proposal.name })
            navigate(`${CONNECTORS_PATH}?${query}`)
            return
        }
        if (!bridge || !proposal.command) return
        setAddingId(proposal.id)
        try {
            const token = await getAccessTokenSilently()
            const server = await addLocalMcpServer(token, {
                name: proposal.name,
                command: proposal.command,
                args: proposal.args ?? [],
                secretNames: proposal.envKeys,
            })
            let toast = t('settingsPage.agentData.adoptedToast', { name: proposal.name })
            try {
                const { stored } = await bridge.adoptProposalSecrets(proposal.id, server.id)
                if (proposal.envKeys.length > 0) {
                    toast = t('settingsPage.agentData.adoptedSecretsToast', { name: proposal.name, count: stored })
                }
            } catch (error) {
                console.error(error)
                if (proposal.envKeys.length > 0) toast = t('settingsPage.agentData.adoptedNoSecretsToast', { name: proposal.name })
            }
            showToast(toast)
            await Promise.all([readData(bridge), loadConnectors()])
        } catch (error: any) {
            console.error(error)
            showToast(error?.message || t('settingsPage.agentData.addErrorToast'))
        } finally {
            setAddingId(null)
        }
    }

    const progressText = (progress: MacImportProgress): string => {
        const phase = t(`settingsPage.agentData.phase_${progress.phase}`, { defaultValue: progress.phase })
        const head = progress.total > 0
            ? t('settingsPage.agentData.progressOf', { phase, done: progress.done, total: progress.total })
            : phase
        return progress.bytes > 0 ? `${head} · ${formatBytes(progress.bytes)}` : head
    }

    const kindLabel = (kind: string): string => t(`settingsPage.agentData.kind_${kind}`, { defaultValue: kind })

    if (!bridge) return <MacUpdateNotice page="agent-data" />

    const ready = !loading && !failed
    const found = sources.filter(source => source.found)
    const importedFrom = sources.filter(source => hasAny(source.imported))
    const summaries = [...(status?.lastSummaries ?? [])].sort(byVendorOrder)
    const count = t('settingsPage.agentData.statusCount', { count: summary?.totals.conversations ?? 0 })
    const knowledge = [
        { title: t('settingsPage.agentData.whatTitle'), text: t('settingsPage.agentData.whatText') },
        { title: t('settingsPage.agentData.neverTitle'), text: t('settingsPage.agentData.neverText') },
        {
            title: t('settingsPage.agentData.whereTitle'),
            text: (
                <>
                    {t('settingsPage.agentData.whereText')}
                    {summary && <> <span className={styles.folder}>{summary.root}</span></>}
                </>
            ),
        },
        { title: t('settingsPage.agentData.originalsTitle'), text: t('settingsPage.agentData.originalsText') },
        ...(terminal ? [{ title: t('settingsPage.agentData.terminalTitle'), text: t('settingsPage.agentData.terminalText') }] : []),
    ]
    const size = narrow ? 'lg' : 'md'

    const shellFile = terminal ? shellFileLabel(terminal.shellFile) : ''
    const offerNextStep = nextStep === 'shown' && terminal != null && !terminal.on

    const plan = originals?.plan ?? null
    const originalsVendor = originals ? vendorLabel(t, originals.vendor) : ''
    const canTrash = plan != null && plan.offered && plan.goes.length > 0 && originals?.result == null
    const failedFiles = originals?.result?.failed ?? []

    const renderPathList = (
        files: { path: string; reason?: string }[],
        open: boolean,
        toggle: () => void,
        testId: string
    ) => (
        <>
            <ul className={styles.planList} data-testid={testId}>
                {(open ? files : files.slice(0, SHORT_LIST)).map((file, index) => (
                    <li key={`${file.path}-${index}`}>
                        <span className={styles.folder}>{file.path}</span>
                        {file.reason && <> — {file.reason}</>}
                    </li>
                ))}
            </ul>
            {files.length > SHORT_LIST && (
                <button type="button" className={styles.textToggle} onClick={toggle} data-testid={`${testId}-toggle`}>
                    {open
                        ? t('settingsPage.agentData.originalsShowFewer')
                        : t('settingsPage.agentData.originalsShowAll', { count: files.length })}
                </button>
            )}
        </>
    )

    return (
        <SettingsFrame
            page="agent-data"
            knowledge={knowledge}
            statusText={ready ? (running ? t('settingsPage.agentData.importing') : count) : undefined}
            status={ready ? (
                <>
                    <StatusPill>{count}</StatusPill>
                    {running && <StatusPill kind="warn" data-testid="agent-data-importing">{t('settingsPage.agentData.importing')}</StatusPill>}
                </>
            ) : undefined}
        >
            {loading ? (
                <p className={styles.empty}>{t('settingsPage.agentData.loading')}</p>
            ) : failed ? (
                <SettingsCard aria-label={t('settingsPage.nav.macAgentData')} data-testid="agent-data-error">
                    <p className={styles.empty}>{t('settingsPage.agentData.loadError')}</p>
                    <div>
                        <PillButton
                            label={t('settingsPage.agentData.retry')}
                            variant="secondary"
                            size={size}
                            onClick={() => void load()}
                            data-testid="agent-data-retry"
                        />
                    </div>
                </SettingsCard>
            ) : (
                <>
                    {offerNextStep && (
                        <div className={styles.callout} role="status" data-testid="agent-data-next-step">
                            <div className={styles.calloutBody}>
                                <p className={styles.calloutTitle}>{t('settingsPage.agentData.terminalNextStepTitle')}</p>
                                <p className={styles.calloutText}>{t('settingsPage.agentData.terminalNextStepText')}</p>
                            </div>
                            <div className={styles.calloutActions}>
                                <PillButton
                                    label={t('settingsPage.agentData.terminalTurnOn')}
                                    variant="secondary"
                                    size="sm"
                                    disabled={copying}
                                    onClick={() => setTerminalDialog(true)}
                                    data-testid="agent-data-next-step-open"
                                />
                                <button
                                    type="button"
                                    className={styles.calloutClose}
                                    aria-label={t('settingsPage.agentData.terminalNextStepDismiss')}
                                    onClick={() => setNextStep('dismissed')}
                                    data-testid="agent-data-next-step-dismiss"
                                >
                                    <span aria-hidden="true">×</span>
                                </button>
                            </div>
                        </div>
                    )}

                    <SettingsCard
                        title={t('settingsPage.agentData.sourcesCard')}
                        hint={
                            <PillButton
                                label={t('settingsPage.agentData.importAll')}
                                variant="secondary"
                                size="sm"
                                disabled={busy || running || found.length === 0}
                                onClick={() => void startImport(found.map(source => source.vendor))}
                                data-testid="agent-data-import-all"
                            />
                        }
                        data-testid="agent-data-sources"
                    >
                        {sources.map(source => {
                            const vendor = source.vendor
                            const name = vendorLabel(t, vendor)
                            const importing = running && (status?.vendors.includes(vendor) ?? false)
                            const progress = status?.progress.find(entry => entry.vendor === vendor)
                            const lastImport = source.lastImportAt ? formatServerDateOnly(source.lastImportAt) : ''
                            return (
                                <SettingsRow
                                    key={vendor}
                                    label={name}
                                    description={source.found
                                        ? <span className={styles.folder}>{source.path}</span>
                                        : t(`settingsPage.agentData.hint_${vendor}`)}
                                    action={source.found ? (
                                        importing ? (
                                            <PillButton
                                                label={t('settingsPage.agentData.cancel')}
                                                variant="secondary"
                                                size="sm"
                                                disabled={busy}
                                                onClick={() => void cancel()}
                                                data-testid={`agent-data-cancel-${vendor}`}
                                            />
                                        ) : (
                                            <PillButton
                                                label={t('settingsPage.agentData.import')}
                                                variant="secondary"
                                                size="sm"
                                                disabled={busy || running}
                                                onClick={() => void startImport([vendor])}
                                                data-testid={`agent-data-import-${vendor}`}
                                            />
                                        )
                                    ) : undefined}
                                    data-testid={`agent-data-source-${vendor}`}
                                >
                                    {source.found ? (
                                        importing ? (
                                            <span className={styles.meta} data-testid={`agent-data-progress-${vendor}`}>
                                                {progress ? progressText(progress) : t('settingsPage.agentData.importing')}
                                            </span>
                                        ) : (
                                            <div className={styles.pills}>
                                                <CountPills counts={source.counts} testId={`agent-data-count-${vendor}`} />
                                                <span className={styles.meta}>
                                                    {lastImport
                                                        ? t('settingsPage.agentData.importedOn', { date: lastImport })
                                                        : t('settingsPage.agentData.notImportedYet')}
                                                </span>
                                            </div>
                                        )
                                    ) : (
                                        <div className={styles.pills}>
                                            <StatusPill kind="unset" data-testid={`agent-data-missing-${vendor}`}>
                                                {t('settingsPage.agentData.notInstalled')}
                                            </StatusPill>
                                        </div>
                                    )}
                                    {source.note && <p className={styles.note}>{source.note}</p>}
                                </SettingsRow>
                            )
                        })}
                    </SettingsCard>

                    {summaries.length > 0 && (
                        <SettingsCard title={t('settingsPage.agentData.lastImportCard')} data-testid="agent-data-last-import">
                            {summaries.map(entry => {
                                const vendor = entry.vendor
                                const errorsOpen = errorsOpenFor === vendor
                                return (
                                    <SettingsRow
                                        key={vendor}
                                        label={vendorLabel(t, vendor)}
                                        description={t('settingsPage.agentData.finishedOn', { date: formatServerDateTime(entry.finishedAt) })}
                                        data-testid={`agent-data-summary-${vendor}`}
                                    >
                                        <div className={styles.pills}>
                                            <CountPills counts={entry.counts} />
                                            {!hasAny(entry.counts) && entry.skipped === 0 && entry.errors.length === 0 && (
                                                <StatusPill kind="unset">{t('settingsPage.agentData.nothingNew')}</StatusPill>
                                            )}
                                            {entry.skipped > 0 && (
                                                <StatusPill>{t('settingsPage.agentData.alreadyThere', { count: entry.skipped })}</StatusPill>
                                            )}
                                            {entry.errors.length > 0 && (
                                                <StatusPill kind="warn">{t('settingsPage.agentData.errors', { count: entry.errors.length })}</StatusPill>
                                            )}
                                            {entry.cancelled && (
                                                <StatusPill kind="warn" data-testid={`agent-data-cancelled-${vendor}`}>
                                                    {t('settingsPage.agentData.cancelled')}
                                                </StatusPill>
                                            )}
                                            {entry.errors.length > 0 && (
                                                <PillButton
                                                    label={t(errorsOpen ? 'settingsPage.agentData.hideErrors' : 'settingsPage.agentData.showErrors')}
                                                    variant="secondary"
                                                    size="sm"
                                                    onClick={() => setErrorsOpenFor(errorsOpen ? null : vendor)}
                                                    data-testid={`agent-data-errors-toggle-${vendor}`}
                                                />
                                            )}
                                        </div>
                                        {errorsOpen && (
                                            <ul className={styles.errorList} data-testid={`agent-data-errors-${vendor}`}>
                                                {entry.errors.map((failure, index) => (
                                                    <li key={`${failure.path}-${index}`}>
                                                        <span className={styles.folder}>{failure.path}</span> — {failure.code}
                                                    </li>
                                                ))}
                                            </ul>
                                        )}
                                    </SettingsRow>
                                )
                            })}
                        </SettingsCard>
                    )}

                    {terminal && (
                        <SettingsCard title={t('settingsPage.agentData.terminalCard')} data-testid="agent-data-terminal">
                            <ToggleRow
                                label={t('settingsPage.agentData.terminalToggle')}
                                description={t('settingsPage.agentData.terminalToggleHint')}
                                checked={terminal.on}
                                disabled={copying || terminalBusy}
                                onChange={checked => (checked ? setTerminalDialog(true) : void turnTerminalOff())}
                                data-testid="agent-data-terminal-toggle"
                            />
                            {copying && (
                                <div className={styles.pills}>
                                    <StatusPill kind="warn" data-testid="agent-data-terminal-copying">
                                        {t('settingsPage.agentData.terminalCopying')}
                                    </StatusPill>
                                </div>
                            )}
                            {terminal.on && (
                                <div className={styles.terminalBlock} data-testid="agent-data-terminal-lines">
                                    {terminal.copiedAt && (
                                        <p className={styles.meta} data-testid="agent-data-terminal-copied">
                                            {t('settingsPage.agentData.terminalCopiedOn', { date: formatServerDateTime(terminal.copiedAt) })}
                                        </p>
                                    )}
                                    <p className={styles.note}>{t('settingsPage.agentData.terminalLinesHint')}</p>
                                    <pre className={styles.codeBlock}>{terminal.lines.join('\n')}</pre>
                                </div>
                            )}
                            {(terminal.on || terminal.inShell) && (
                                <div className={styles.pills}>
                                    {terminal.on && (
                                        <PillButton
                                            label={t('settingsPage.agentData.terminalCopy')}
                                            icon={ICONS.COPY}
                                            variant="secondary"
                                            size="sm"
                                            onClick={() => void copyLines()}
                                            data-testid="agent-data-terminal-copy"
                                        />
                                    )}
                                    {terminal.inShell ? (
                                        <>
                                            <StatusPill kind="ok" data-testid="agent-data-terminal-in-shell">
                                                {t('settingsPage.agentData.terminalInShell', { file: shellFile })}
                                            </StatusPill>
                                            <PillButton
                                                label={t('settingsPage.agentData.terminalShellRemove', { file: shellFile })}
                                                variant="secondary"
                                                size="sm"
                                                disabled={terminalBusy}
                                                onClick={() => void removeFromShell()}
                                                data-testid="agent-data-terminal-shell-remove"
                                            />
                                        </>
                                    ) : (
                                        <PillButton
                                            label={t('settingsPage.agentData.terminalShellAdd', { file: shellFile })}
                                            variant="secondary"
                                            size="sm"
                                            disabled={terminalBusy}
                                            onClick={() => void addToShell()}
                                            data-testid="agent-data-terminal-shell-add"
                                        />
                                    )}
                                </div>
                            )}
                            {terminal.on && (
                                <p className={styles.note} data-testid="agent-data-terminal-live">{t('settingsPage.agentData.terminalLive')}</p>
                            )}
                        </SettingsCard>
                    )}

                    <SettingsCard title={t('settingsPage.agentData.mcpCard')} data-testid="agent-data-mcp">
                        {proposals.length === 0 ? (
                            <p className={styles.empty}>{t('settingsPage.agentData.mcpEmpty')}</p>
                        ) : (
                            proposals.map(proposal => {
                                const keys = [...proposal.envKeys, ...proposal.headerKeys]
                                const target = proposal.url ?? [proposal.command, ...(proposal.args ?? [])].filter(Boolean).join(' ')
                                const adopted = adoptedAs(proposal)
                                const adding = addingId === proposal.id
                                return (
                                    <SettingsRow
                                        key={proposal.id}
                                        label={proposal.name}
                                        description={<span className={styles.folder}>{target}</span>}
                                        action={adopted ? undefined : (
                                            <PillButton
                                                label={t(adding ? 'settingsPage.agentData.adding' : 'settingsPage.agentData.addToApp')}
                                                variant="secondary"
                                                size="sm"
                                                disabled={addingId != null}
                                                onClick={() => void adopt(proposal)}
                                                data-testid={`agent-data-add-${proposal.id}`}
                                            />
                                        )}
                                        data-testid={`agent-data-proposal-${proposal.id}`}
                                    >
                                        <div className={styles.pills}>
                                            <StatusPill>{t('settingsPage.agentData.mcpFrom', { vendor: vendorLabel(t, proposal.vendor) })}</StatusPill>
                                            {adopted && (
                                                <StatusPill kind="ok" data-testid={`agent-data-adopted-${proposal.id}`}>
                                                    {t('settingsPage.agentData.alreadyAdded')}
                                                </StatusPill>
                                            )}
                                            {keys.length > 0 && (
                                                <span className={styles.meta}>{t('settingsPage.agentData.mcpNeeds', { keys: keys.join(', ') })}</span>
                                            )}
                                        </div>
                                    </SettingsRow>
                                )
                            })
                        )}
                    </SettingsCard>

                    <SettingsCard title={t('settingsPage.agentData.folderCard')} data-testid="agent-data-folder">
                        <SettingsRow
                            label={t('settingsPage.agentData.folderLocation')}
                            description={<span className={styles.folder}>{summary?.root}</span>}
                            action={
                                <PillButton
                                    label={t('settingsPage.agentData.reveal')}
                                    variant="secondary"
                                    size="sm"
                                    disabled={busy}
                                    onClick={() => void reveal()}
                                    data-testid="agent-data-reveal"
                                />
                            }
                        />
                        {importedFrom.map(source => (
                            <SettingsRow
                                key={source.vendor}
                                label={t('settingsPage.agentData.importedFrom', { vendor: vendorLabel(t, source.vendor) })}
                                action={
                                    <div className={styles.actions}>
                                        <PillButton
                                            label={t('settingsPage.agentData.removeImported')}
                                            variant="secondary"
                                            size="sm"
                                            disabled={running}
                                            onClick={() => setRemoving(source.vendor)}
                                            data-testid={`agent-data-remove-${source.vendor}`}
                                        />
                                        <PillButton
                                            label={t('settingsPage.agentData.removeOriginals')}
                                            variant="secondary"
                                            size="sm"
                                            disabled={running}
                                            onClick={() => void openOriginals(source.vendor)}
                                            data-testid={`agent-data-originals-${source.vendor}`}
                                        />
                                    </div>
                                }
                                data-testid={`agent-data-imported-${source.vendor}`}
                            >
                                <div className={styles.pills}>
                                    <CountPills counts={source.imported} />
                                </div>
                            </SettingsRow>
                        ))}
                    </SettingsCard>
                </>
            )}

            <Modal
                isOpen={removing != null}
                onClose={() => !removeBusy && setRemoving(null)}
                title={removing ? t('settingsPage.agentData.removeTitle', { vendor: vendorLabel(t, removing) }) : ''}
                maxWidth="28rem"
            >
                <p className={styles.dialogText} data-testid="agent-data-remove-dialog">
                    {removing && t('settingsPage.agentData.removeText', { vendor: vendorLabel(t, removing) })}
                </p>
                <div className={styles.dialogActions}>
                    <PillButton
                        label={t('settingsPage.agentData.cancel')}
                        variant="secondary"
                        disabled={removeBusy}
                        onClick={() => setRemoving(null)}
                    />
                    <PillButton
                        label={t(removeBusy ? 'settingsPage.agentData.removing' : 'settingsPage.agentData.remove')}
                        variant="danger"
                        disabled={removeBusy}
                        onClick={() => void remove()}
                        data-testid="agent-data-remove-confirm"
                    />
                </div>
            </Modal>

            <Modal
                isOpen={terminalDialog}
                onClose={() => setTerminalDialog(false)}
                title={t('settingsPage.agentData.terminalDialogTitle')}
                maxWidth="30rem"
            >
                <div data-testid="agent-data-terminal-dialog">
                    <p className={styles.dialogText}>{t('settingsPage.agentData.terminalDialogWhat')}</p>
                    <p className={styles.dialogText}>{t('settingsPage.agentData.terminalDialogCopy')}</p>
                    <p className={styles.dialogText}>{t('settingsPage.agentData.terminalDialogSignIn')}</p>
                    <p className={styles.dialogText}>{t('settingsPage.agentData.terminalDialogOriginals')}</p>
                    <div className={styles.dialogActions}>
                        <PillButton
                            label={t('settingsPage.agentData.cancel')}
                            variant="secondary"
                            onClick={() => setTerminalDialog(false)}
                        />
                        <PillButton
                            label={t('settingsPage.agentData.terminalTurnOn')}
                            onClick={turnTerminalOn}
                            data-testid="agent-data-terminal-confirm"
                        />
                    </div>
                </div>
            </Modal>

            <Modal
                isOpen={originals != null}
                onClose={() => !originalsBusy && setOriginals(null)}
                title={originals ? t('settingsPage.agentData.originalsDialogTitle', { vendor: originalsVendor }) : ''}
                maxWidth="32rem"
            >
                <div data-testid="agent-data-originals-dialog">
                    {!plan ? (
                        <p className={styles.dialogText}>{t('settingsPage.agentData.originalsPlanning', { vendor: originalsVendor })}</p>
                    ) : !plan.offered ? (
                        <p className={styles.dialogText}>{plan.reason}</p>
                    ) : plan.goes.length === 0 ? (
                        <p className={styles.dialogText}>{t('settingsPage.agentData.originalsNothing', { vendor: originalsVendor })}</p>
                    ) : (
                        <>
                            <section className={styles.planSection}>
                                <p className={styles.planTitle}>{t('settingsPage.agentData.originalsGoes')}</p>
                                <p className={styles.meta} data-testid="agent-data-originals-total">
                                    {t('settingsPage.agentData.originalsGoesCount', { count: plan.goes.length, size: formatBytes(plan.bytes) })}
                                </p>
                                {byKind(plan).map(([kind, files]) => (
                                    <div key={kind} className={styles.planGroup} data-testid={`agent-data-originals-kind-${kind}`}>
                                        {kindLabel(kind)} · {t('settingsPage.agentData.originalsGoesCount', {
                                            count: files.length,
                                            size: formatBytes(files.reduce((total, file) => total + file.bytes, 0)),
                                        })}
                                        <ul className={styles.planList}>
                                            {files.slice(0, EXAMPLE_PATHS).map(file => (
                                                <li key={file.path}><span className={styles.folder}>{file.path}</span></li>
                                            ))}
                                            {files.length > EXAMPLE_PATHS && (
                                                <li className={styles.meta}>
                                                    {t('settingsPage.agentData.originalsAndMore', { count: files.length - EXAMPLE_PATHS })}
                                                </li>
                                            )}
                                        </ul>
                                    </div>
                                ))}
                            </section>
                            {plan.stays.length > 0 && (
                                <section className={styles.planSection}>
                                    <p className={styles.planTitle}>
                                        {t('settingsPage.agentData.originalsStays')} · {t('settingsPage.agentData.originalsStaysCount', { count: plan.stays.length })}
                                    </p>
                                    {renderPathList(plan.stays, staysOpen, () => setStaysOpen(open => !open), 'agent-data-originals-stays')}
                                </section>
                            )}
                            {failedFiles.length > 0 && (
                                <section className={styles.planSection}>
                                    <p className={styles.planTitle}>
                                        {t('settingsPage.agentData.originalsFailedList')} · {t('settingsPage.agentData.originalsFailed', { count: failedFiles.length })}
                                    </p>
                                    {renderPathList(failedFiles, failedOpen, () => setFailedOpen(open => !open), 'agent-data-originals-failed')}
                                </section>
                            )}
                            <p className={styles.dialogText}>{t('settingsPage.agentData.originalsNote', { vendor: originalsVendor })}</p>
                        </>
                    )}
                    <div className={styles.dialogActions}>
                        {canTrash ? (
                            <>
                                <PillButton
                                    label={t('settingsPage.agentData.cancel')}
                                    variant="secondary"
                                    disabled={originalsBusy}
                                    onClick={() => setOriginals(null)}
                                />
                                <PillButton
                                    label={t(originalsBusy ? 'settingsPage.agentData.movingToTrash' : 'settingsPage.agentData.moveToTrash')}
                                    variant="danger"
                                    disabled={originalsBusy}
                                    onClick={() => void trashOriginals()}
                                    data-testid="agent-data-originals-confirm"
                                />
                            </>
                        ) : (
                            <PillButton
                                label={t('settingsPage.agentData.close')}
                                variant="secondary"
                                disabled={originalsBusy}
                                onClick={() => setOriginals(null)}
                                data-testid="agent-data-originals-close"
                            />
                        )}
                    </div>
                </div>
            </Modal>
        </SettingsFrame>
    )
}
