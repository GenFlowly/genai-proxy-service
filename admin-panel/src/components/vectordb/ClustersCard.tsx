import { KeyboardEvent, ReactNode, useState } from 'react'
import { ActionMenu, formatCompactCount, PillButton, SettingsCard, StatusPill } from '@genflowly/component-library'
import type { ActionMenuItem } from '@genflowly/component-library'
import { ICONS } from '../../constants/icons'
import { SystemApiKey } from '../../models/systemApiKeys.models'
import { timeAgo } from '../../lib/format'
import { isLive, statusView } from '../../lib/systemKeys'
import { capacityText, customersText, retirable } from '../../lib/vectorDb'
import { TierChip } from '../Chips'
import { useShell } from '../../shell/ShellContext'
import { AddClusterForm, RotateTokenForm } from './ClusterForms'
import { ClusterActions } from './useClusterActions'
import table from '../AdminTable.module.css'
import styles from '../keys/keys.module.css'

interface ClustersCardProps {
    clusters: SystemApiKey[]
    selectedKeyId: string | null
    onSelect: (cluster: SystemApiKey) => void
    adding: boolean
    onAdd: () => void
    onAddDone: (cluster: SystemApiKey | null) => void
    rotatingKeyId: string | null
    onRotate: (cluster: SystemApiKey | null) => void
    actions: ClusterActions
}

function countPills(clusters: SystemApiKey[]): ReactNode[] {
    const count = (status: SystemApiKey['status']) => clusters.filter((cluster) => cluster.status === status).length
    const pills: ReactNode[] = []
    if (count('ACTIVE') > 0) pills.push(<StatusPill key="active" kind="ok">{count('ACTIVE')} active</StatusPill>)
    if (count('STANDBY') > 0) pills.push(<StatusPill key="standby" kind="locked">{count('STANDBY')} on standby</StatusPill>)
    if (count('INVALID') > 0) pills.push(<StatusPill key="invalid" kind="warn">{count('INVALID')} invalid</StatusPill>)
    if (!clusters.some(isLive)) pills.push(<StatusPill key="none" kind="unset">no cluster</StatusPill>)
    return pills
}

/**
 * The Zilliz Cloud card: a row per cluster with its tier, endpoint hint, status, capacity,
 * operations and last use, and the inline Add cluster and Rotate token forms. Retired clusters
 * fold away behind a toggle.
 */
export default function ClustersCard({
    clusters,
    selectedKeyId,
    onSelect,
    adding,
    onAdd,
    onAddDone,
    rotatingKeyId,
    onRotate,
    actions,
}: ClustersCardProps) {
    const { isPhone } = useShell()
    const [showRetired, setShowRetired] = useState(false)
    const retired = clusters.filter((cluster) => !isLive(cluster))
    const shown = showRetired ? clusters : clusters.filter(isLive)
    const rotating = clusters.find((cluster) => cluster.keyId === rotatingKeyId)

    const more = (cluster: SystemApiKey): ActionMenuItem[] => {
        if (cluster.status === 'RETIRED') return []
        const items: ActionMenuItem[] = [
            { label: 'Validate again', onClick: () => void actions.validate(cluster), testId: `cluster-validate-${cluster.keyId}` },
        ]
        if (cluster.status === 'ACTIVE') items.push({ label: 'Move to standby', onClick: () => void actions.moveToStandby(cluster), testId: `cluster-standby-${cluster.keyId}` })
        if (retirable(cluster)) items.push({ label: 'Retire', onClick: () => void actions.retire(cluster), testId: `cluster-retire-${cluster.keyId}` })
        return items
    }

    const rowActions = (cluster: SystemApiKey) => {
        const busy = actions.busyKeyId === cluster.keyId
        const main = cluster.status === 'RETIRED' ? null
            : cluster.status === 'STANDBY' ? { label: 'Activate', run: () => void actions.activate(cluster) }
                : { label: cluster.keyId === rotatingKeyId ? 'Rotating…' : 'Rotate token', run: () => onRotate(cluster) }
        const items = more(cluster)
        return (
            <span className={isPhone ? table.phoneActions : table.acts} onClick={(event) => event.stopPropagation()}>
                {main && (
                    <PillButton
                        label={main.label}
                        variant="secondary"
                        size="sm"
                        disabled={busy || cluster.keyId === rotatingKeyId}
                        onClick={main.run}
                        data-testid={`cluster-primary-${cluster.keyId}`}
                    />
                )}
                {items.length > 0 && (
                    <ActionMenu label={`More actions for ${cluster.label}`} items={items} className={styles.more} data-testid={`cluster-more-${cluster.keyId}`} />
                )}
            </span>
        )
    }

    const onRowKey = (event: KeyboardEvent, cluster: SystemApiKey) => {
        if (event.target !== event.currentTarget) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        onSelect(cluster)
    }

    const operations = (cluster: SystemApiKey) => cluster.usage?.last30Days
        ? `${formatCompactCount(cluster.usage.last30Days.requestCount)} ops`
        : '—'

    const desktopTable = (
        <div className={table.scroll}>
            <table className={`${table.table} ${table.selectable}`}>
                <thead>
                    <tr>
                        <th scope="col">Cluster</th>
                        <th scope="col">Tier</th>
                        <th scope="col">Endpoint</th>
                        <th scope="col">Status</th>
                        <th scope="col">Capacity</th>
                        <th scope="col" className={table.num}>30 days</th>
                        <th scope="col">Last used</th>
                        <th scope="col"><span className={styles.visuallyHidden}>Actions</span></th>
                    </tr>
                </thead>
                <tbody>
                    {shown.map((cluster) => {
                        const status = statusView(cluster)
                        const selected = cluster.keyId === selectedKeyId
                        const dim = cluster.status === 'INVALID' || cluster.status === 'RETIRED' ? table.dim : ''
                        return (
                            <tr
                                key={cluster.keyId}
                                className={[selected ? table.selected : '', dim].filter(Boolean).join(' ') || undefined}
                                aria-selected={selected}
                                tabIndex={0}
                                onClick={() => onSelect(cluster)}
                                onKeyDown={(event) => onRowKey(event, cluster)}
                                data-testid={`cluster-row-${cluster.keyId}`}
                            >
                                <td>
                                    <span className={table.stack}>
                                        <span className={table.strong}>{cluster.label}</span>
                                        <span className={`${table.mono} ${table.muted}`}>token …{cluster.keyLast4}</span>
                                    </span>
                                </td>
                                <td><TierChip tier={cluster.tier} /></td>
                                <td><span className={table.mono}>{cluster.endpointHint ?? '—'}</span></td>
                                <td><StatusPill kind={status.kind} data-testid={`cluster-status-${cluster.keyId}`}>{status.label}</StatusPill></td>
                                <td>
                                    <span className={table.stack}>
                                        <span className={table.strong}>{customersText(cluster)}</span>
                                        <span className={table.small}>{capacityText(cluster)}</span>
                                    </span>
                                </td>
                                <td className={table.num}>{operations(cluster)}</td>
                                <td>{cluster.lastUsedAt ? timeAgo(cluster.lastUsedAt) : <span className={table.muted}>Never</span>}</td>
                                <td>{rowActions(cluster)}</td>
                            </tr>
                        )
                    })}
                </tbody>
            </table>
        </div>
    )

    const phoneRows = (
        <div className={table.phoneRows}>
            {shown.map((cluster) => {
                const status = statusView(cluster)
                return (
                    <div key={cluster.keyId} className={table.phoneRow} data-testid={`cluster-row-${cluster.keyId}`}>
                        <div className={table.phoneTop}>
                            <span className={table.phoneTitle}>{cluster.label}</span>
                            <TierChip tier={cluster.tier} />
                            <StatusPill kind={status.kind} data-testid={`cluster-status-${cluster.keyId}`}>{status.label}</StatusPill>
                        </div>
                        <div className={table.phoneMeta}>
                            <span className={table.mono}>{cluster.endpointHint ?? '—'}</span>
                            <span>·</span>
                            <span>{customersText(cluster)}</span>
                            <span>·</span>
                            <span>{capacityText(cluster)}</span>
                        </div>
                        {rowActions(cluster)}
                    </div>
                )
            })}
        </div>
    )

    const hint = isPhone ? undefined : (
        <span className={styles.cardHint}>
            <span>Nightly keep-alive read on each cluster</span>
            {!adding && <PillButton label="Add cluster" icon={ICONS.PLUS} iconSize={12} variant="secondary" size="sm" onClick={onAdd} data-testid="add-cluster-card" />}
        </span>
    )

    return (
        <SettingsCard title="Zilliz Cloud" icon={ICONS.SAVE} pills={<>{countPills(clusters)}</>} hint={hint} flush data-testid="clusters-card">
            {shown.length > 0 ? (isPhone ? phoneRows : desktopTable) : (
                <div className={styles.empty} data-testid="clusters-empty">
                    <span>
                        {clusters.length > 0
                            ? 'Every cluster is retired.'
                            : 'No cluster. PAYGO customers have no knowledge base or memory recall until one is added for their tier.'}
                    </span>
                </div>
            )}
            {retired.length > 0 && (
                <div className={styles.retiredToggle}>
                    <button type="button" className={styles.linkButton} onClick={() => setShowRetired((value) => !value)} data-testid="toggle-retired-clusters">
                        {showRetired ? 'Hide retired clusters' : `Show ${retired.length} retired ${retired.length === 1 ? 'cluster' : 'clusters'}`}
                    </button>
                </div>
            )}
            {rotating && rotating.status !== 'RETIRED' && (
                <RotateTokenForm
                    key={rotating.keyId}
                    cluster={rotating}
                    onCancel={() => onRotate(null)}
                    onRotated={(updated) => {
                        onRotate(null)
                        onSelect(updated)
                    }}
                />
            )}
            {adding && <AddClusterForm onCancel={() => onAddDone(null)} onAdded={(cluster) => onAddDone(cluster)} />}
        </SettingsCard>
    )
}
