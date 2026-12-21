import { useQuery } from '@tanstack/react-query'
import { BarChart, formatCompactCount, PillButton, SettingsCard, StatusPill } from '@genflowly/component-library'
import { queries } from '../../api/queries'
import { ICONS } from '../../constants/icons'
import { SystemApiKey } from '../../models/systemApiKeys.models'
import { dateTime, longDate, utcDateText } from '../../lib/format'
import { statusView, tierLabel, ZERO_TOTALS } from '../../lib/systemKeys'
import { capacityText, customersText, retirable } from '../../lib/vectorDb'
import { ClusterActions } from './useClusterActions'
import styles from '../keys/keys.module.css'

const USAGE_DAYS = 30

interface ClusterDockProps {
    cluster: SystemApiKey
    actions: ClusterActions
    onRotate: (cluster: SystemApiKey) => void
}

function statusDetail(cluster: SystemApiKey): string {
    switch (cluster.status) {
        case 'ACTIVE':
            return cluster.createdAt ? `Active since ${longDate(cluster.createdAt)}` : 'Active'
        case 'STANDBY':
            return 'On standby: no new customers; its customers keep using it'
        case 'INVALID':
            return [cluster.invalidAt ? `Invalid since ${longDate(cluster.invalidAt)}` : 'Invalid', cluster.invalidReason].filter(Boolean).join(' · ')
        case 'RETIRING':
            return cluster.retireAt ? `Retiring on ${longDate(cluster.retireAt)}` : 'Retiring'
        case 'RETIRED':
            return cluster.retireAt ? `Retired on ${longDate(cluster.retireAt)}` : 'Retired'
        default:
            return String(cluster.status)
    }
}

/**
 * The selected cluster in the right dock: its details, its capacity and customers, its operations
 * over 30 days by day and by kind, and the actions its status allows.
 */
export default function ClusterDock({ cluster, actions, onRotate }: ClusterDockProps) {
    const usage = useQuery(queries.systemApiKeyUsage(cluster.keyId, USAGE_DAYS))
    const busy = actions.busyKeyId === cluster.keyId
    const status = statusView(cluster)
    const last30 = usage.data?.totals ?? cluster.usage?.last30Days ?? ZERO_TOTALS
    const points = (usage.data?.daily ?? []).map((day) => ({
        key: day.date,
        value: day.totals.requestCount,
        axisLabel: utcDateText(day.date),
        tooltipTitle: utcDateText(day.date, { weekday: 'short', month: 'short', day: 'numeric' }),
        tooltipDetail: `${formatCompactCount(day.totals.requestCount)} operations`,
    }))

    return (
        <>
            <SettingsCard title={cluster.label} icon={ICONS.INFO} pills={<StatusPill kind={status.kind}>{status.label}</StatusPill>} data-testid="cluster-dock-details">
                <dl className={styles.kv}>
                    <dt>Cluster</dt><dd className={styles.mono} data-testid="cluster-dock-endpoint">{cluster.endpointHint ?? '—'}</dd>
                    <dt>Tier</dt><dd>{tierLabel(cluster.tier)}</dd>
                    <dt>Status</dt><dd data-testid="cluster-dock-status">{statusDetail(cluster)}</dd>
                    <dt>Token</dt>
                    <dd>
                        <span className={styles.mono}>…{cluster.keyLast4}</span>
                        {cluster.validatedAt ? ` · validated ${longDate(cluster.validatedAt)}` : ''}
                    </dd>
                    <dt>Keep-alive</dt><dd>{cluster.capacityCheckedAt ? dateTime(cluster.capacityCheckedAt) : 'Not run yet'}</dd>
                    <dt>Last used</dt><dd>{cluster.lastUsedAt ? dateTime(cluster.lastUsedAt) : 'Never'}</dd>
                    {cluster.createdBy && (<><dt>Added by</dt><dd className={styles.mono}>{cluster.createdBy}</dd></>)}
                    <dt>Cluster id</dt><dd className={styles.mono}>{cluster.keyId}</dd>
                </dl>
            </SettingsCard>

            <SettingsCard title="Capacity" icon={ICONS.SAVE} data-testid="cluster-dock-capacity">
                <dl className={styles.kv}>
                    <dt>Customers</dt><dd data-testid="cluster-dock-customers">{customersText(cluster)}</dd>
                    <dt>Storage</dt><dd data-testid="cluster-dock-rows">{capacityText(cluster)}</dd>
                </dl>
            </SettingsCard>

            <SettingsCard title="Operations" icon={ICONS.TOKENS} pills={<StatusPill>{USAGE_DAYS} days</StatusPill>} data-testid="cluster-dock-usage">
                {usage.isPending ? (
                    <p className={styles.muted} role="status">Loading operations…</p>
                ) : usage.isError ? (
                    <p className={styles.muted}>The daily operations could not be loaded.</p>
                ) : (
                    <BarChart points={points} formatValue={(value) => formatCompactCount(value)} aria-label="Operations per day" height={96} data-testid="cluster-dock-chart" />
                )}
                <dl className={styles.kv}>
                    <dt>{USAGE_DAYS} days</dt>
                    <dd data-testid="cluster-dock-30-days">{formatCompactCount(last30.requestCount)} operations</dd>
                    {usage.data && usage.data.byModel.length > 0 && (
                        <>
                            <dt>By kind</dt>
                            <dd data-testid="cluster-dock-by-op">
                                {[...usage.data.byModel]
                                    .sort((a, b) => b.totals.requestCount - a.totals.requestCount)
                                    .map((row) => (
                                        <span key={row.model} className={styles.line}>
                                            {row.model} {formatCompactCount(row.totals.requestCount)}
                                        </span>
                                    ))}
                            </dd>
                        </>
                    )}
                </dl>
            </SettingsCard>

            {cluster.status !== 'RETIRED' && (
                <SettingsCard title="Actions" icon={ICONS.STEPS} data-testid="cluster-dock-actions">
                    <div className={styles.dockButtons}>
                        <PillButton
                            label="Rotate token"
                            icon={ICONS.REFRESH}
                            iconSize={14}
                            size="sm"
                            className={styles.block}
                            disabled={busy}
                            onClick={() => onRotate(cluster)}
                            data-testid="cluster-dock-rotate"
                        />
                        <PillButton
                            label="Validate again"
                            icon={ICONS.VALID}
                            iconSize={14}
                            variant="secondary"
                            size="sm"
                            className={styles.block}
                            disabled={busy}
                            onClick={() => void actions.validate(cluster)}
                            data-testid="cluster-dock-validate"
                        />
                        {cluster.status === 'ACTIVE' && (
                            <PillButton label="Move to standby" variant="secondary" size="sm" className={styles.block} disabled={busy} onClick={() => void actions.moveToStandby(cluster)} data-testid="cluster-dock-standby" />
                        )}
                        {cluster.status === 'STANDBY' && (
                            <PillButton label="Activate" variant="secondary" size="sm" className={styles.block} disabled={busy} onClick={() => void actions.activate(cluster)} data-testid="cluster-dock-activate" />
                        )}
                        <PillButton
                            label="Retire"
                            icon={ICONS.TRASH}
                            iconSize={14}
                            variant="danger"
                            size="sm"
                            className={styles.block}
                            disabled={busy || !retirable(cluster)}
                            onClick={() => void actions.retire(cluster)}
                            data-testid="cluster-dock-retire"
                        />
                        {!retirable(cluster) && (
                            <p className={styles.muted} data-testid="cluster-dock-retire-note">
                                Retire is possible once no customer is assigned to it and it holds no rows.
                            </p>
                        )}
                    </div>
                </SettingsCard>
            )}
        </>
    )
}
