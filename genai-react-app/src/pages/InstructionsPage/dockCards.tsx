import React from 'react'
import { Link } from 'react-router'
import { useTranslation } from 'react-i18next'
import { SidebarWidget } from '@genflowly/component-library'
import type { SidebarListGroup } from '@genflowly/component-library'
import { VersionReasonContext, versionReasonText } from '../../components/VersionHistory/versionReason'
import { ICONS } from '../../constants/icons'
import { VersionedType, VersionSummary } from '../../services/versioningService'
import { shortWhen } from './instructionLabels'
import styles from './InstructionsPage.module.scss'

/** One line of a dock card: what it is on the left, its value on the right. */
export function KeyValue({ label, value, testId }: { label: string; value: React.ReactNode; testId: string }) {
    return (
        <div className={styles.keyValue} data-testid={testId}>
            <span className={styles.key}>{label}</span>
            <span className={styles.value}>{value}</span>
        </div>
    )
}

export interface VersionsCardProps {
    type: VersionedType
    /** The published version; 0 before the first commit. */
    version: number
    /** The draft row's changes since the published version; null: no draft row. */
    draftChanges: number | null
    versions?: VersionSummary[]
    versionsFailed: boolean
    /** The version open on the sheet; null for the draft. */
    shownVersion: number | null
    reasonContext: VersionReasonContext
    /** Where All versions goes; none before the first commit. */
    historyPath: string | null
    onOpenVersion: (version: number) => void
    onOpenDraft: () => void
    /** Prefix of the rows' test ids. */
    testId: string
}

/** The dock's Versions card: the draft row, then the newest versions with why each was made. */
export function VersionsCard(props: VersionsCardProps): React.ReactElement {
    const { t } = useTranslation()
    const { version, draftChanges, shownVersion, testId } = props
    const row = (label: string, detail: string) => (
        <span className={styles.row}>
            <span className={styles.versionLabel}>{label}</span>
            {detail ? <span className={styles.versionDetail} title={detail}>{detail}</span> : null}
        </span>
    )
    const items: SidebarListGroup['items'] = []
    if (draftChanges !== null) {
        items.push({
            id: 'draft',
            label: row(
                t('instructionsPage.dock.draft'),
                version === 0
                    ? t('instructionsPage.dock.notCommitted')
                    : draftChanges > 0
                        ? t('instructionsPage.dock.changesSince', { count: draftChanges, version })
                        : t('instructionsPage.dock.noChanges'),
            ),
            isActive: shownVersion === null,
            ariaCurrent: 'page' as const,
            onSelect: props.onOpenDraft,
            testId: `${testId}-version-draft`,
        })
    }
    for (const summary of props.versions ?? []) {
        const reason = summary.message || (summary.reason === 'COMMITTED' ? '' : versionReasonText(summary, props.type, t, props.reasonContext))
        items.push({
            id: `v${summary.version}`,
            label: row(t('instructionsPage.dock.versionRow', { version: summary.version, date: shortWhen(t, summary.createdAt) }), reason),
            isActive: shownVersion === summary.version || (draftChanges === null && shownVersion === null && summary.version === version),
            ariaCurrent: 'page' as const,
            onSelect: () => props.onOpenVersion(summary.version),
            testId: `${testId}-version-${summary.version}`,
        })
    }
    return (
        <SidebarWidget
            variant="history"
            title={t('instructionsPage.dock.versions')}
            icon={ICONS.HISTORY}
            data-testid={`${testId}-versions`}
            list={{
                groups: items.length > 0 ? [{ id: 'versions', label: '', items }] : [],
                isLoading: version > 0 && !props.versions && !props.versionsFailed,
                hasError: props.versionsFailed && items.length === 0,
                errorText: t('instructionsPage.dock.versionsFailed'),
                emptyText: '',
                listAriaLabel: t('instructionsPage.dock.versions'),
                footer: props.historyPath ? (
                    <Link className={`${styles.cardLink} ${styles.cardFooterLink}`} to={props.historyPath} data-testid={`${testId}-all-versions`}>
                        {t('instructionsPage.dock.allVersions')}
                    </Link>
                ) : undefined,
                'data-testid': `${testId}-versions-list`,
            }}
        />
    )
}
