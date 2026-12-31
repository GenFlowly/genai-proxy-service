import React, { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Modal, PillButton, SettingsCard, SettingsRow, StatusPill } from '@genflowly/component-library'
import i18n from '../../../../i18n'
import { useToast } from '../../../../context/ToastContext'
import { bridgeErrorCode, localTime, serverMessageText } from '../../../../utils/serverMessage'
import {
    HostIdentity,
    MacPartition,
    MacSyncBridge,
    MacSyncStatus,
    diagnosticsBridge,
    hostIdentityBridge,
    syncBridge,
} from '../../../../utils/macBridge'
import { SettingsFrame } from '../SettingsFrame'
import { attachItems } from './AttachLocalDataDialog'
import { useSettingsShell } from '../../SettingsShellContext'
import styles from './MacAppPages.module.scss'

/** The page's own wording of a sync error code, else the server message's, else the code itself. */
export function syncErrorText(code: string, minimumVersion?: string | null): string {
    if (code === 'DESKTOP_UPDATE_REQUIRED' && minimumVersion) return i18n.t('settingsPage.macAccount.updateRequiredTo', { version: minimumVersion })
    const key = `settingsPage.macAccount.errors.${code}`
    return i18n.exists(key) ? i18n.t(key) : serverMessageText({ code }, code)
}

/** The toast for a refused bridge call: its code's wording (PARTITION_BUSY, say) when the page knows it, else the generic one. */
export function refusalText(error: unknown, fallback: string): string {
    const code = bridgeErrorCode(error)
    const known = !!code && (i18n.exists(`settingsPage.macAccount.errors.${code}`) || i18n.exists(`serverMessages.${code}`))
    return known ? syncErrorText(code) : fallback
}

const countValues = (counts: NonNullable<MacPartition['counts']>) => ({
    conversations: counts.conversations,
    projects: counts.projects ?? 0,
    agents: counts.agents,
    instructions: counts.instructions ?? 0,
    parts: counts.parts ?? 0,
    jobs: counts.jobs,
})

/**
 * Mac app › Account (UA-461): who you are on this Mac, sign in and out, what on this Mac is not
 * attached to an account yet, where the sync stands with Sync now, and the accounts with data on
 * this Mac, each removable. Everything comes through the Mac app's bridge.
 */
export function MacAccountSettings(): React.ReactElement {
    const { t } = useTranslation()
    const { showToast } = useToast()
    const { narrow } = useSettingsShell()
    const identityBridge = hostIdentityBridge()
    const bridge = syncBridge()
    const diagnostics = diagnosticsBridge()
    const [exporting, setExporting] = useState(false)

    const exportDiagnostics = async () => {
        if (!diagnostics) return
        setExporting(true)
        try {
            if (await diagnostics.exportDiagnostics()) showToast(t('macApp.engine.diagnosticsSaved'), { duration: 6000 })
        } catch {
            showToast(t('settingsPage.macAccount.diagnosticsFailed'))
        } finally {
            setExporting(false)
        }
    }

    const [identity, setIdentity] = useState<HostIdentity | null>(null)
    const [status, setStatus] = useState<MacSyncStatus | null>(null)
    const [partitions, setPartitions] = useState<MacPartition[]>([])
    const [loading, setLoading] = useState(true)
    const [failed, setFailed] = useState(false)
    const [busy, setBusy] = useState<string | null>(null)
    const [removing, setRemoving] = useState<MacPartition | null>(null)
    /** How many statuses the Mac app sent; one that came while the page was read is later than the one read. */
    const statusesSent = useRef(0)

    const load = useCallback(async () => {
        if (!identityBridge) {
            setLoading(false)
            return
        }
        try {
            setFailed(false)
            const sentBefore = statusesSent.current
            const [who, sync, accounts] = await Promise.all([
                identityBridge.identity(),
                bridge ? bridge.syncStatus() : Promise.resolve(null),
                bridge ? bridge.partitions() : Promise.resolve([]),
            ])
            setIdentity(who)
            if (statusesSent.current === sentBefore) setStatus(sync)
            setPartitions(accounts)
        } catch (error) {
            console.error(error)
            setFailed(true)
        } finally {
            setLoading(false)
        }
    }, [identityBridge, bridge])

    useEffect(() => {
        void load()
    }, [load])

    useEffect(() => {
        if (!identityBridge) return
        const stopIdentity = identityBridge.onIdentityChange(next => {
            setIdentity(next)
            void load()
        })
        const stopStatus = bridge?.onSyncStatus(next => {
            statusesSent.current += 1
            setStatus(next)
        })
        return () => {
            stopIdentity()
            stopStatus?.()
        }
    }, [identityBridge, bridge, load])

    /**
     * One bridge call, the page read again after it, a toast when the Mac app refused. A sign-out ends, and data
     * goes, with another account on the page by then: what became of it is said all the same. A sync is its account's.
     */
    const run = async (what: string, call: (mac: MacSyncBridge) => Promise<void>) => {
        if (!bridge) return
        setBusy(what)
        try {
            await call(bridge)
        } catch (error) {
            console.error(error)
            showToast(refusalText(error, t('settingsPage.macAccount.errorToast')), { acrossAccounts: what !== 'sync' })
        } finally {
            setBusy(null)
        }
        await load()
    }

    const signIn = () => run('sign-in', mac => mac.signIn())
    const signOut = () => run('sign-out', async mac => {
        const result = await mac.signOut()
        if (result && result.keysRemoved > 0) showToast(t('settingsPage.macAccount.keysRemovedToast', { account: accountName }), { acrossAccounts: true })
    })
    /** The question names the keys that go along, so it is asked here too. */
    const attach = () => run('attach', async mac => {
        if (mac.offerAttach) {
            await mac.offerAttach()
            return
        }
        await mac.attachLocalData()
        showToast(t('settingsPage.macAccount.attachedToast', { account: accountName }), { acrossAccounts: true })
    })
    const syncNow = () => run('sync', async mac => {
        const next = await mac.syncNow()
        setStatus(next)
        if (!next.lastError) showToast(t('settingsPage.macAccount.syncedToast'))
    })
    const remove = (partition: MacPartition) => run(`remove-${partition.id}`, async mac => {
        const removed = await mac.removeAccountData(partition.id)
        setRemoving(null)
        showToast(t(removed?.later ? 'settingsPage.macAccount.removedLaterToast' : 'settingsPage.macAccount.removedToast'), { acrossAccounts: true })
    })

    const hasAccount = identity?.mode === 'signedIn' || identity?.mode === 'cached'
    const accountName = hasAccount ? identity.user.name : t('settingsPage.macAccount.thisMac')
    const cached = identity?.mode === 'cached'
    const offline = !!status && (!status.online || status.phase === 'offline')
    const local = status?.local ?? { conversations: 0, agents: 0, jobs: 0, instructions: 0, parts: 0, connectors: 0 }
    const localTotal = local.conversations + local.agents + local.jobs + (local.instructions ?? 0) + (local.parts ?? 0) + (local.connectors ?? 0) + (local.vendorKeys ?? 0)
    const size = narrow ? 'lg' : 'md'
    const ready = !loading && !failed
    const knowledge = [
        { title: t('settingsPage.macAccount.whoTitle'), text: t('settingsPage.macAccount.whoText') },
        { title: t('settingsPage.macAccount.syncTitle'), text: t('settingsPage.macAccount.syncText') },
    ]
    const statusText = ready && identity ? (cached || offline ? t('settingsPage.macAccount.offline') : accountName) : undefined

    const identityPills = identity && hasAccount ? (
        <span className={styles.pills}>
            {cached || offline
                ? <StatusPill kind="warn" data-testid="mac-account-offline">{t('settingsPage.macAccount.offline')}</StatusPill>
                : <StatusPill kind="ok" data-testid="mac-account-signed-in">{t('settingsPage.macAccount.signedIn')}</StatusPill>}
        </span>
    ) : null

    return (
        <SettingsFrame
            page="mac-account"
            knowledge={knowledge}
            statusText={statusText}
            status={statusText ? <StatusPill kind={cached || offline ? 'warn' : 'neutral'}>{statusText}</StatusPill> : undefined}
        >
            {loading ? (
                <p className={styles.empty}>{t('settingsPage.macAccount.loading')}</p>
            ) : !identityBridge ? (
                <SettingsCard aria-label={t('settingsPage.nav.macAccount')} data-testid="mac-account-update">
                    <p className={styles.empty}>{t('settingsPage.macAccount.update')}</p>
                </SettingsCard>
            ) : failed || !identity ? (
                <SettingsCard aria-label={t('settingsPage.nav.macAccount')} data-testid="mac-account-error">
                    <p className={styles.empty}>{t('settingsPage.macAccount.loadError')}</p>
                    <div>
                        <PillButton label={t('settingsPage.macAccount.retry')} variant="secondary" size={size} onClick={() => void load()} data-testid="mac-account-retry" />
                    </div>
                </SettingsCard>
            ) : (
                <>
                    <SettingsCard title={t('settingsPage.macAccount.identityCard')} data-testid="mac-account-identity">
                        <SettingsRow
                            label={(
                                <span className={styles.identity}>
                                    {hasAccount && identity.user.picture
                                        ? <img className={styles.avatar} src={identity.user.picture} alt="" />
                                        : <span className={styles.avatarFallback} aria-hidden="true">{accountName.slice(0, 1).toUpperCase()}</span>}
                                    <span className={styles.identityText}>
                                        <span className={styles.identityName} data-testid="mac-account-name">{accountName}</span>
                                        {hasAccount && identity.user.email && <span className={styles.meta} data-testid="mac-account-email">{identity.user.email}</span>}
                                    </span>
                                </span>
                            )}
                            description={hasAccount ? undefined : t('settingsPage.macAccount.thisMacText')}
                            action={hasAccount ? (
                                <PillButton label={t('settingsPage.macAccount.signOut')} variant="secondary" size="sm" disabled={busy !== null} onClick={() => void signOut()} data-testid="mac-account-sign-out" />
                            ) : (
                                <PillButton label={t('settingsPage.macAccount.signIn')} size="sm" disabled={busy !== null} onClick={() => void signIn()} data-testid="mac-account-sign-in" />
                            )}
                        >
                            {identityPills}
                            {status?.detached && hasAccount && (
                                <p className={styles.meta} data-testid="mac-account-detached">{t('settingsPage.macAccount.detached')}</p>
                            )}
                        </SettingsRow>
                    </SettingsCard>

                    <SettingsCard title={t('settingsPage.macAccount.localCard')} data-testid="mac-account-local">
                        {localTotal === 0 ? (
                            <p className={styles.empty}>{t('settingsPage.macAccount.localEmpty')}</p>
                        ) : (
                            <SettingsRow
                                label={t('settingsPage.macAccount.localItems', { items: attachItems(t, local) })}
                                description={!hasAccount
                                    ? t('settingsPage.macAccount.attachNeedsAccount')
                                    : local.jobs > 0 ? t('settingsPage.macAccount.localRuns', { count: local.jobs }) : undefined}
                                action={(
                                    <PillButton
                                        label={t('settingsPage.macAccount.attach')}
                                        size="sm"
                                        disabled={!hasAccount || !bridge || busy !== null}
                                        onClick={() => void attach()}
                                        data-testid="mac-account-attach"
                                    />
                                )}
                                data-testid="mac-account-local-row"
                            />
                        )}
                    </SettingsCard>

                    {hasAccount && status && (
                        <SettingsCard
                            title={t('settingsPage.macAccount.syncCard')}
                            pills={<StatusPill kind={offline || status.phase === 'halted' || status.lastError ? 'warn' : status.phase === 'idle' ? 'ok' : 'neutral'} data-testid="mac-account-phase">{t(`settingsPage.macAccount.phase.${status.phase}`)}</StatusPill>}
                            data-testid="mac-account-sync"
                        >
                            <SettingsRow
                                label={t('settingsPage.macAccount.lastSync')}
                                action={<span className={styles.meta} data-testid="mac-account-last-sync">{status.lastSyncAt ? localTime(status.lastSyncAt) : t('settingsPage.macAccount.never')}</span>}
                                stackOnNarrow={false}
                            />
                            <SettingsRow
                                label={t('settingsPage.macAccount.pending')}
                                action={<span className={styles.meta} data-testid="mac-account-pending">{status.pendingCount}</span>}
                                stackOnNarrow={false}
                            />
                            <SettingsRow
                                label={t('settingsPage.macAccount.lastError')}
                                action={<span className={styles.meta} data-testid="mac-account-last-error">{status.lastError ? syncErrorText(status.lastError, status.minimumVersion) : t('settingsPage.macAccount.noError')}</span>}
                                stackOnNarrow={false}
                            />
                            <SettingsRow
                                label={t('settingsPage.macAccount.syncNow')}
                                action={(
                                    <PillButton
                                        label={t(status.phase === 'syncing' || busy === 'sync' ? 'settingsPage.macAccount.syncing' : 'settingsPage.macAccount.syncNow')}
                                        variant="secondary"
                                        size="sm"
                                        disabled={!bridge || cached || status.phase === 'syncing' || busy !== null}
                                        onClick={() => void syncNow()}
                                        data-testid="mac-account-sync-now"
                                    />
                                )}
                            />
                        </SettingsCard>
                    )}

                    <SettingsCard title={t('settingsPage.macAccount.accountsCard')} data-testid="mac-account-partitions">
                        {partitions.length === 0 ? (
                            <p className={styles.empty}>{t('settingsPage.macAccount.noAccounts')}</p>
                        ) : partitions.map(partition => (
                            <SettingsRow
                                key={partition.id}
                                label={partition.displayName ?? partition.id}
                                description={partition.counts ? t('settingsPage.macAccount.accountCounts', countValues(partition.counts)) : undefined}
                                action={(
                                    <PillButton
                                        label={t('settingsPage.macAccount.remove')}
                                        variant="danger"
                                        size="sm"
                                        disabled={busy !== null}
                                        onClick={() => setRemoving(partition)}
                                        data-testid={`mac-account-remove-${partition.id}`}
                                    />
                                )}
                                data-testid={`mac-account-partition-${partition.id}`}
                            >
                                {(partition.current || (status?.detached && partition.current)) && (
                                    <span className={styles.pills}>
                                        {partition.current && <StatusPill kind="neutral">{t('settingsPage.macAccount.current')}</StatusPill>}
                                        {partition.current && status?.detached && <StatusPill kind="warn" data-testid={`mac-account-gone-${partition.id}`}>{t('settingsPage.macAccount.gone')}</StatusPill>}
                                    </span>
                                )}
                            </SettingsRow>
                        ))}
                    </SettingsCard>

                    {diagnostics && (
                        <SettingsCard title={t('settingsPage.macAccount.diagnosticsCard')} data-testid="mac-account-diagnostics">
                            <SettingsRow
                                label={t('macApp.engine.exportDiagnostics')}
                                description={t('settingsPage.macAccount.diagnosticsText')}
                                action={(
                                    <PillButton
                                        label={t('macApp.engine.exportDiagnostics')}
                                        variant="secondary"
                                        size="sm"
                                        disabled={exporting}
                                        onClick={() => void exportDiagnostics()}
                                        data-testid="mac-account-export-diagnostics"
                                    />
                                )}
                            />
                        </SettingsCard>
                    )}

                    <Modal
                        isOpen={removing != null}
                        onClose={() => busy === null && setRemoving(null)}
                        title={removing ? t('settingsPage.macAccount.removeTitle', { account: removing.displayName ?? removing.id }) : ''}
                        maxWidth="28rem"
                    >
                        {removing && (
                            <div data-testid="mac-account-remove-dialog">
                                <p className={styles.dialogText}>
                                    {removing.counts ? t('settingsPage.macAccount.removeText', countValues(removing.counts)) : t('settingsPage.macAccount.removeAllText')}
                                </p>
                                {removing.current && <p className={styles.dialogText}>{t('settingsPage.macAccount.removeCurrent')}</p>}
                                <div className={styles.dialogActions}>
                                    <PillButton label={t('settingsPage.macAccount.cancel')} variant="secondary" disabled={busy !== null} onClick={() => setRemoving(null)} />
                                    <PillButton
                                        label={t(busy?.startsWith('remove-') ? 'settingsPage.macAccount.removing' : 'settingsPage.macAccount.removeConfirm')}
                                        variant="danger"
                                        disabled={busy !== null}
                                        onClick={() => void remove(removing)}
                                        data-testid="mac-account-remove-confirm"
                                    />
                                </div>
                            </div>
                        )}
                    </Modal>
                </>
            )}
        </SettingsFrame>
    )
}
