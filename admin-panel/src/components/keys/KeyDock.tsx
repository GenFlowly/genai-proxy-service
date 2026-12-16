import { useQuery } from '@tanstack/react-query'
import { BarChart, formatCompactCount, PillButton, SettingsCard, StatusPill } from '@genflowly/component-library'
import { queries } from '../../api/queries'
import { ICONS } from '../../constants/icons'
import { SystemApiKey } from '../../models/systemApiKeys.models'
import { chartUsd, dateTime, longDate, usd, utcDateText } from '../../lib/format'
import { isRotatable, statusView, tierLabel, tokensOf, ZERO_TOTALS } from '../../lib/systemKeys'
import { KeyActions } from './useKeyActions'
import styles from './keys.module.css'

const USAGE_DAYS = 30

interface KeyDockProps {
    keyItem: SystemApiKey
    vendorName: (vendor: string) => string
    actions: KeyActions
    onRotate: (key: SystemApiKey) => void
}

/** What the status line says beyond the pill: since when, until when, or why. */
function statusDetail(key: SystemApiKey): string {
    switch (key.status) {
        case 'ACTIVE':
            return key.createdAt ? `Active since ${longDate(key.createdAt)}` : 'Active'
        case 'STANDBY':
            return key.updatedAt ? `On standby since ${longDate(key.updatedAt)}` : 'On standby'
        case 'RETIRING':
            return key.retireAt ? `Retiring on ${longDate(key.retireAt)}` : 'Retiring'
        case 'INVALID':
            return [key.invalidAt ? `Invalid since ${longDate(key.invalidAt)}` : 'Invalid', key.invalidReason].filter(Boolean).join(' · ')
        case 'RETIRED':
            return key.retireAt ? `Retired on ${longDate(key.retireAt)}` : 'Retired'
        default:
            return String(key.status)
    }
}

/**
 * The selected key in the right dock: its details, its last 30 days by day and by model with the
 * month so far, and every action its status allows.
 */
export default function KeyDock({ keyItem: key, vendorName, actions, onRotate }: KeyDockProps) {
    const usage = useQuery(queries.systemApiKeyUsage(key.keyId, USAGE_DAYS))
    const busy = actions.busyKeyId === key.keyId
    const status = statusView(key)
    const last30 = usage.data?.totals ?? key.usage?.last30Days ?? ZERO_TOTALS
    const month = key.usage?.monthToDate ?? ZERO_TOTALS
    const points = (usage.data?.daily ?? []).map((day) => ({
        key: day.date,
        value: day.totals.costUsd,
        axisLabel: utcDateText(day.date),
        tooltipTitle: utcDateText(day.date, { weekday: 'short', month: 'short', day: 'numeric' }),
        tooltipDetail: `${formatCompactCount(day.totals.requestCount)} requests`,
    }))

    return (
        <>
            <SettingsCard title={key.label} icon={ICONS.INFO} pills={<StatusPill kind={status.kind}>{status.label}</StatusPill>} data-testid="key-dock-details">
                <dl className={styles.kv}>
                    <dt>Vendor</dt><dd>{vendorName(key.aiVendor)} · <span className={styles.mono}>…{key.keyLast4}</span></dd>
                    <dt>Tier</dt><dd>{tierLabel(key.tier)}</dd>
                    <dt>Model lock</dt><dd>{key.lockedModel ?? 'Any model'}</dd>
                    <dt>Status</dt><dd data-testid="key-dock-status">{statusDetail(key)}</dd>
                    {key.validatedAt && (<><dt>Validated</dt><dd>{dateTime(key.validatedAt)}</dd></>)}
                    <dt>Last used</dt><dd>{key.lastUsedAt ? dateTime(key.lastUsedAt) : 'Never'}</dd>
                    {key.createdBy && (<><dt>Added by</dt><dd className={styles.mono}>{key.createdBy}</dd></>)}
                    <dt>Key id</dt><dd className={styles.mono}>{key.keyId}</dd>
                </dl>
            </SettingsCard>

            <SettingsCard title="Usage" icon={ICONS.TOKENS} pills={<StatusPill>{USAGE_DAYS} days</StatusPill>} data-testid="key-dock-usage">
                {usage.isPending ? (
                    <p className={styles.muted} role="status">Loading usage…</p>
                ) : usage.isError ? (
                    <p className={styles.muted}>The daily usage could not be loaded.</p>
                ) : (
                    <BarChart points={points} formatValue={chartUsd} aria-label="Cost per day" height={96} data-testid="key-dock-chart" />
                )}
                <dl className={styles.kv}>
                    <dt>{USAGE_DAYS} days</dt>
                    <dd data-testid="key-dock-30-days">
                        {usd(last30.costUsd)} · {formatCompactCount(tokensOf(last30))} tokens · {formatCompactCount(last30.requestCount)} requests
                    </dd>
                    <dt>Month to date</dt>
                    <dd data-testid="key-dock-month">{usd(month.costUsd)} · {formatCompactCount(tokensOf(month))} tokens</dd>
                    {usage.data && usage.data.byModel.length > 0 && (
                        <>
                            <dt>By model</dt>
                            <dd data-testid="key-dock-by-model">
                                {usage.data.byModel.map((row) => (
                                    <span key={row.model} className={styles.line}>
                                        {row.model} {usd(row.totals.costUsd)}{row.model === key.lockedModel ? ' (locked)' : ''}
                                    </span>
                                ))}
                            </dd>
                        </>
                    )}
                    <dt>Tokens</dt>
                    <dd>
                        {formatCompactCount(last30.inputTokens)} in · {formatCompactCount(last30.outputTokens)} out · {formatCompactCount(last30.cacheReadTokens)} cached
                    </dd>
                </dl>
            </SettingsCard>

            {key.status !== 'RETIRED' && (
                <SettingsCard title="Actions" icon={ICONS.STEPS} data-testid="key-dock-actions">
                    <div className={styles.dockButtons}>
                        {isRotatable(key.status) && (
                            <PillButton
                                label={key.status === 'INVALID' ? 'Replace key' : 'Rotate key'}
                                icon={ICONS.REFRESH}
                                iconSize={14}
                                size="sm"
                                className={styles.block}
                                disabled={busy}
                                onClick={() => onRotate(key)}
                                data-testid="key-dock-rotate"
                            />
                        )}
                        <PillButton
                            label="Validate again"
                            icon={ICONS.VALID}
                            iconSize={14}
                            variant="secondary"
                            size="sm"
                            className={styles.block}
                            disabled={busy}
                            onClick={() => void actions.validate(key)}
                            data-testid="key-dock-validate"
                        />
                        {key.status === 'ACTIVE' && (
                            <PillButton label="Move to standby" variant="secondary" size="sm" className={styles.block} disabled={busy} onClick={() => void actions.moveToStandby(key)} data-testid="key-dock-standby" />
                        )}
                        {key.status === 'STANDBY' && (
                            <PillButton label="Activate" variant="secondary" size="sm" className={styles.block} disabled={busy} onClick={() => void actions.activate(key)} data-testid="key-dock-activate" />
                        )}
                        <PillButton
                            label={key.status === 'RETIRING' ? 'Retire now' : 'Retire'}
                            icon={ICONS.TRASH}
                            iconSize={14}
                            variant="danger"
                            size="sm"
                            className={styles.block}
                            disabled={busy}
                            onClick={() => void actions.retire(key)}
                            data-testid="key-dock-retire"
                        />
                    </div>
                </SettingsCard>
            )}
        </>
    )
}
