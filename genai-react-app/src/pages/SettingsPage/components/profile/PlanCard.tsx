import React from 'react'
import { useTranslation } from 'react-i18next'
import { Grid, GridCol, SettingsCard, SettingsRow, StatusPill } from '@genflowly/component-library'
import { usePaygo, usePaygoNotice } from '../../../../hooks/usePaygo'
import { localTime, serverMessageText } from '../../../../utils/serverMessage'
import { formatUsd } from '../usage/usageFormat'
import styles from './ProfilePages.module.scss'

interface MeterProps {
    label: string
    used: number
    cap: number
    /** "$0.42 of $1.00" */
    value: string
    /** When this cap resets, ISO-8601 UTC. */
    resetsAt: string
    'data-testid': string
}

/** One FREE cap: what is used of it, a bar that turns red at the cap, and when it resets. */
function UsageMeter({ label, used, cap, value, resetsAt, 'data-testid': testId }: MeterProps): React.ReactElement {
    const { t } = useTranslation()
    const fraction = cap > 0 ? used / cap : 1
    const clamped = Math.max(0, Math.min(1, Number.isFinite(fraction) ? fraction : 0))
    return (
        <div className={styles.meterBlock} data-testid={testId}>
            <span className={styles.meterLabel}>{label}</span>
            <span className={styles.meterValue}>{value}</span>
            <div
                className={`${styles.meter} ${fraction >= 1 ? styles.meterFull : ''}`}
                role="meter"
                aria-label={label}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(clamped * 100)}
            >
                <i className={styles.meterFill} style={{ width: `${clamped * 100}%` }} />
            </div>
            <span className={styles.meterReset}>{t('settingsPage.plan.resets', { time: localTime(resetsAt) })}</span>
        </div>
    )
}

/**
 * Profile › Account › Plan: how the customer's AI runs (their own keys, or
 * pay as you go) and, on the free plan, today's and this month's usage
 * against its limits. Everything comes from /onboard; it makes no request.
 */
export function PlanCard(): React.ReactElement | null {
    const { t } = useTranslation()
    const { accountClass, tier, usage } = usePaygo()
    const notice = usePaygoNotice()
    if (!accountClass) return null

    if (accountClass === 'BYOK') {
        return (
            <SettingsCard title={t('settingsPage.plan.card')} data-testid="plan-card">
                <SettingsRow label={t('settingsPage.plan.byok')} description={t('settingsPage.plan.byokText')} />
            </SettingsCard>
        )
    }

    const free = tier !== 'PAID'
    const atCap = notice?.code === 'LIMIT_REACHED'
    return (
        <SettingsCard
            title={t('settingsPage.plan.card')}
            pills={tier ? (
                <StatusPill kind={atCap ? 'warn' : 'neutral'} data-testid="plan-tier">
                    {t(free ? 'settingsPage.plan.free' : 'settingsPage.plan.paid')}
                </StatusPill>
            ) : undefined}
            data-testid="plan-card"
        >
            <SettingsRow
                label={t('settingsPage.plan.paygo')}
                description={t(free ? 'settingsPage.plan.freeText' : 'settingsPage.plan.paidText')}
            />
            {notice && (
                <p className={styles.planNotice} role="status" data-testid="plan-notice">
                    {serverMessageText(notice)}
                </p>
            )}
            {free && usage && (
                <Grid gap="sm" className={styles.meters}>
                    <GridCol span={12} md={4}>
                        <UsageMeter
                            label={t('settingsPage.plan.today')}
                            used={usage.usdToday}
                            cap={usage.caps.usdPerDay}
                            value={t('settingsPage.plan.ofCap', { used: formatUsd(usage.usdToday), cap: formatUsd(usage.caps.usdPerDay) })}
                            resetsAt={usage.dayResetsAt}
                            data-testid="plan-meter-today"
                        />
                    </GridCol>
                    <GridCol span={12} md={4}>
                        <UsageMeter
                            label={t('settingsPage.plan.month')}
                            used={usage.usdMonth}
                            cap={usage.caps.usdPerMonth}
                            value={t('settingsPage.plan.ofCap', { used: formatUsd(usage.usdMonth), cap: formatUsd(usage.caps.usdPerMonth) })}
                            resetsAt={usage.monthResetsAt}
                            data-testid="plan-meter-month"
                        />
                    </GridCol>
                    <GridCol span={12} md={4}>
                        <UsageMeter
                            label={t('settingsPage.plan.requestsToday')}
                            used={usage.requestsToday}
                            cap={usage.caps.requestsPerDay}
                            value={t('settingsPage.plan.ofCap', {
                                used: usage.requestsToday.toLocaleString(),
                                cap: usage.caps.requestsPerDay.toLocaleString(),
                            })}
                            resetsAt={usage.dayResetsAt}
                            data-testid="plan-meter-requests"
                        />
                    </GridCol>
                </Grid>
            )}
        </SettingsCard>
    )
}
