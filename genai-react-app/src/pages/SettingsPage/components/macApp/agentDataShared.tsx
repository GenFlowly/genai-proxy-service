import React from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { SettingsCard, StatusPill } from '@genflowly/component-library'
import { MAC_VENDORS, MacDataCounts, MacVendor } from '../../../../utils/macBridge'
import { SettingsFrame } from '../SettingsFrame'
import styles from './MacAppPages.module.scss'

/** A vendor as people know it; a vendor the Mac app adds later falls back to its id. */
export function vendorLabel(t: TFunction, vendor: string): string {
    return t(`settingsPage.macVendors.${vendor}`, { defaultValue: vendor })
}

/** Sorts by the order the pages list the coding agents in. */
export function byVendorOrder<T extends { vendor: MacVendor }>(a: T, b: T): number {
    return MAC_VENDORS.indexOf(a.vendor) - MAC_VENDORS.indexOf(b.vendor)
}

const COUNT_KINDS: (keyof MacDataCounts)[] = ['conversations', 'notes', 'instructions', 'skills', 'mcpServers']

export function hasAny(counts: MacDataCounts): boolean {
    return COUNT_KINDS.some(kind => counts[kind] > 0)
}

/** One pill per kind of data that has any, e.g. "12 conversations", "2 skills". */
export function CountPills({ counts, testId }: { counts: MacDataCounts; testId?: string }): React.ReactElement {
    const { t } = useTranslation()
    return (
        <>
            {COUNT_KINDS.filter(kind => counts[kind] > 0).map(kind => (
                <StatusPill key={kind} data-testid={testId ? `${testId}-${kind}` : undefined}>
                    {t(`settingsPage.agentData.${kind}`, { count: counts[kind] })}
                </StatusPill>
            ))}
        </>
    )
}

/** What a Mac app from before the agent data folder shows in its place. */
export function MacUpdateNotice({ page }: { page: string }): React.ReactElement {
    const { t } = useTranslation()
    return (
        <SettingsFrame page={page}>
            <SettingsCard aria-label={t('settingsPage.macUpdate.notice')} data-testid="mac-update-notice">
                <p className={styles.empty}>{t('settingsPage.macUpdate.notice')}</p>
            </SettingsCard>
        </SettingsFrame>
    )
}
