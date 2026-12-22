import React, { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
    Modal,
    PillButton,
    SettingsCard,
    SettingsRow,
    StatusPill,
    formatServerDateOnly,
    formatServerDateTime,
} from '@genflowly/component-library'
import { useToast } from '../../../../context/ToastContext'
import {
    MacAgentDataBridge,
    MacAgentDataSource,
    MacAgentDataSummary,
    MacImportProgress,
    MacImportStatus,
    MacMcpProposal,
    MacVendor,
    agentDataBridge,
} from '../../../../utils/macBridge'
import { SettingsFrame } from '../SettingsFrame'
import { useSettingsShell } from '../../SettingsShellContext'
import { CountPills, MacUpdateNotice, byVendorOrder, hasAny, vendorLabel } from './agentDataShared'
import styles from './MacAppPages.module.scss'

/** How often the page asks the Mac app how a running import goes. */
const POLL_MS = 500

const formatBytes = (bytes: number): string => {
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
    if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`
    return `${Math.max(1, Math.round(bytes / 1024))} KB`
}

/**
 * Mac app › Agent data: what the coding agents on this Mac keep, an import of
 * it into the Mac app's agent data folder, and what the last import brought.
 * Everything here lives on the Mac, so it is read and changed through the
 * Mac app's bridge; an import runs in the Mac app and this page watches it.
 */
export function AgentDataSettings(): React.ReactElement {
    const { t } = useTranslation()
    const { showToast } = useToast()
    const { narrow } = useSettingsShell()
    const bridge = agentDataBridge()

    const [sources, setSources] = useState<MacAgentDataSource[]>([])
    const [summary, setSummary] = useState<MacAgentDataSummary | null>(null)
    const [status, setStatus] = useState<MacImportStatus | null>(null)
    const [proposals, setProposals] = useState<MacMcpProposal[]>([])
    const [loading, setLoading] = useState(true)
    const [failed, setFailed] = useState(false)
    // An import, cancel or reveal call in flight
    const [busy, setBusy] = useState(false)
    // The vendor whose imports are up for removal, and whether that runs
    const [removing, setRemoving] = useState<MacVendor | null>(null)
    const [removeBusy, setRemoveBusy] = useState(false)
    const [errorsOpenFor, setErrorsOpenFor] = useState<MacVendor | null>(null)

    const readData = useCallback(async (mac: MacAgentDataBridge) => {
        const [found, folder, servers] = await Promise.all([mac.agentDataSources(), mac.agentDataSummary(), mac.mcpProposals()])
        setSources([...found].sort(byVendorOrder))
        setSummary(folder)
        setProposals(servers)
    }, [])

    const load = useCallback(async () => {
        if (!bridge) return
        try {
            setFailed(false)
            const [, current] = await Promise.all([readData(bridge), bridge.importStatus()])
            setStatus(current)
        } catch (error) {
            console.error(error)
            setFailed(true)
        } finally {
            setLoading(false)
        }
    }, [bridge, readData])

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
                if (!next.running) await readData(bridge)
            } catch (error) {
                console.error(error)
            }
        }, POLL_MS)
        return () => clearInterval(timer)
    }, [bridge, running, readData])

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
        if (!next.running) await readData(mac)
    })

    const cancel = () => call(async mac => {
        await mac.cancelImport()
        setStatus(await mac.importStatus())
    })

    const reveal = () => call(mac => mac.revealAgentData())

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

    const progressText = (progress: MacImportProgress): string => {
        const phase = t(`settingsPage.agentData.phase_${progress.phase}`, { defaultValue: progress.phase })
        const head = progress.total > 0
            ? t('settingsPage.agentData.progressOf', { phase, done: progress.done, total: progress.total })
            : phase
        return progress.bytes > 0 ? `${head} · ${formatBytes(progress.bytes)}` : head
    }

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
    ]
    const size = narrow ? 'lg' : 'md'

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

                    <SettingsCard title={t('settingsPage.agentData.mcpCard')} data-testid="agent-data-mcp">
                        {proposals.length === 0 ? (
                            <p className={styles.empty}>{t('settingsPage.agentData.mcpEmpty')}</p>
                        ) : (
                            <>
                                {proposals.map(proposal => {
                                    const keys = [...proposal.envKeys, ...proposal.headerKeys]
                                    const target = proposal.url ?? [proposal.command, ...(proposal.args ?? [])].filter(Boolean).join(' ')
                                    return (
                                        <SettingsRow
                                            key={proposal.id}
                                            label={proposal.name}
                                            description={<span className={styles.folder}>{target}</span>}
                                            data-testid={`agent-data-proposal-${proposal.id}`}
                                        >
                                            <div className={styles.pills}>
                                                <StatusPill>{t('settingsPage.agentData.mcpFrom', { vendor: vendorLabel(t, proposal.vendor) })}</StatusPill>
                                                {proposal.adoptedAs && (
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
                                })}
                                <p className={styles.note}>{t('settingsPage.agentData.mcpComingSoon')}</p>
                            </>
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
                                    <PillButton
                                        label={t('settingsPage.agentData.removeImported')}
                                        variant="secondary"
                                        size="sm"
                                        disabled={running}
                                        onClick={() => setRemoving(source.vendor)}
                                        data-testid={`agent-data-remove-${source.vendor}`}
                                    />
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
        </SettingsFrame>
    )
}
