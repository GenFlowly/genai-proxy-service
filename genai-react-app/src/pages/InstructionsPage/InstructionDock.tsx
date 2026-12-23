import React from 'react'
import { Link } from 'react-router'
import { useTranslation } from 'react-i18next'
import { CollapseStrip, PillButton, SidebarRail, SidebarStack, SidebarWidget } from '@genflowly/component-library'
import type { SidebarListGroup } from '@genflowly/component-library'
import { ConversationList, DetailRow, DetailRows, UsageStats } from '../../components/DetailPage/DetailParts'
import { VersionReasonContext, versionReasonText } from '../../components/VersionHistory/versionReason'
import { ICONS } from '../../constants/icons'
import { useLayout } from '../../context/LayoutContext'
import { InstructionUsageResponse } from '../../models/instruction.models'
import { VersionSummary } from '../../services/versioningService'
import { formatServerDateOnly, formatServerTime } from '../../utils/timeUtils'
import { shortWhen, usageSummary } from './instructionLabels'
import { instructionPath } from './instructionPaths'
import styles from './InstructionsPage.module.scss'

const DOCK_CONVERSATIONS = 4

type T = ReturnType<typeof useTranslation>['t']

/** "v4 · Nov 30, 2026", or "v4" for a version saved before dates were kept. */
const versionLabel = (t: T, version: number, at: string | null | undefined) =>
    at ? t('instructionsPage.dock.versionValue', { version, date: formatServerDateOnly(at) }) : t('instructionsPage.row.version', { version })

/** What the dock shows about the instruction on screen. */
export interface InstructionDockModel {
    instructionId: string | null
    /** The published version; 0 before the first commit. */
    version: number
    committedAt?: string | null
    createdBy: string
    sharing: string
    canShare: boolean
    /** The draft row's changes since the published version; null: no draft row. */
    draftChanges: number | null
    usage?: InstructionUsageResponse
    usageFailed: boolean
    versions?: VersionSummary[]
    versionsFailed: boolean
    /** The version open on the sheet; null for the draft. */
    shownVersion: number | null
    reasonContext: VersionReasonContext
    onManageSharing: () => void
    onOpenVersion: (version: number) => void
    onOpenDraft: () => void
}

function KeyValue({ label, value, testId }: { label: string; value: React.ReactNode; testId: string }) {
    return (
        <div className={styles.keyValue} data-testid={testId}>
            <span className={styles.key}>{label}</span>
            <span className={styles.value}>{value}</span>
        </div>
    )
}

function DetailsCard({ model }: { model: InstructionDockModel }) {
    const { t } = useTranslation()
    return (
        <SidebarWidget title={t('instructionsPage.dock.details')} icon={ICONS.DOCUMENT_TEXT} data-testid="instruction-details">
            <div className={styles.cardBody}>
                <KeyValue
                    label={t('instructionsPage.dock.version')}
                    value={model.version > 0 ? versionLabel(t, model.version, model.committedAt) : t('instructionsPage.dock.versionNone')}
                    testId="instruction-details-version"
                />
                <KeyValue label={t('instructionsPage.dock.createdBy')} value={model.createdBy} testId="instruction-details-creator" />
                <KeyValue label={t('instructionsPage.dock.sharing')} value={model.sharing} testId="instruction-details-sharing" />
                {model.canShare && model.version > 0 && (
                    <PillButton
                        variant="secondary"
                        size="sm"
                        className={styles.cardAction}
                        label={t('instructionsPage.dock.manageSharing')}
                        onClick={model.onManageSharing}
                        data-testid="instruction-manage-sharing"
                    />
                )}
            </div>
        </SidebarWidget>
    )
}

function UsageCard({ model }: { model: InstructionDockModel }) {
    const { t } = useTranslation()
    const usage = model.usage
    const items = (usage?.conversations ?? []).slice(0, DOCK_CONVERSATIONS).map(conversation => ({
        key: conversation.conversationId,
        conversationId: conversation.conversationId,
        title: conversation.title,
        available: true,
        meta: conversation.firstUsedAt ? t('instructionsPage.usage.firstUsed', { date: formatServerDateOnly(conversation.firstUsedAt) }) : undefined,
    }))
    return (
        <SidebarWidget title={t('instructionsPage.dock.usage')} icon={ICONS.CHAT_BUBBLE} data-testid="instruction-usage">
            <div className={styles.cardBody}>
                {model.usageFailed ? (
                    <p className={styles.cardNote}>{t('instructionsPage.dock.usageFailed')}</p>
                ) : (
                    <UsageStats
                        stats={[
                            { value: usage?.usageCount ?? 0, label: t('instructionsPage.dock.chatsUsedIt') },
                            {
                                value: usage?.lastUsedAt ? formatServerDateOnly(usage.lastUsedAt) : t('instructionsPage.dock.notYet'),
                                label: usage?.lastUsedAt
                                    ? t('instructionsPage.dock.lastUsedAt', { time: formatServerTime(usage.lastUsedAt) })
                                    : t('instructionsPage.dock.lastUsed'),
                            },
                        ]}
                    />
                )}
                {items.length > 0 && (
                    <ConversationList
                        plain
                        items={items}
                        label={t('instructionsPage.dock.usedIn')}
                        untitled={t('memoryPage.changes.untitledConversation')}
                        deleted={t('memoryPage.changes.deletedConversation')}
                    />
                )}
                {(usage?.usageCount ?? 0) > 0 && model.instructionId && (
                    <Link className={styles.cardLink} to={instructionPath(model.instructionId, '/usage')} data-testid="instruction-see-all-usage">
                        {t('instructionsPage.dock.seeAllUsage')}
                    </Link>
                )}
            </div>
        </SidebarWidget>
    )
}

function VersionsCard({ model }: { model: InstructionDockModel }) {
    const { t } = useTranslation()
    const row = (label: string, detail: string) => (
        <span className={styles.row}>
            <span className={styles.versionLabel}>{label}</span>
            {detail ? <span className={styles.versionDetail} title={detail}>{detail}</span> : null}
        </span>
    )
    const items: SidebarListGroup['items'] = []
    if (model.draftChanges !== null) {
        items.push({
            id: 'draft',
            label: row(
                t('instructionsPage.dock.draft'),
                model.version === 0
                    ? t('instructionsPage.dock.notCommitted')
                    : model.draftChanges > 0
                        ? t('instructionsPage.dock.changesSince', { count: model.draftChanges, version: model.version })
                        : t('instructionsPage.dock.noChanges'),
            ),
            isActive: model.shownVersion === null,
            ariaCurrent: 'page' as const,
            onSelect: model.onOpenDraft,
            testId: 'instruction-version-draft',
        })
    }
    for (const summary of model.versions ?? []) {
        const reason = summary.message || (summary.reason === 'COMMITTED' ? '' : versionReasonText(summary, 'instructions', t, model.reasonContext))
        items.push({
            id: `v${summary.version}`,
            label: row(t('instructionsPage.dock.versionRow', { version: summary.version, date: shortWhen(t, summary.createdAt) }), reason),
            isActive: model.shownVersion === summary.version || (model.draftChanges === null && model.shownVersion === null && summary.version === model.version),
            ariaCurrent: 'page' as const,
            onSelect: () => model.onOpenVersion(summary.version),
            testId: `instruction-version-${summary.version}`,
        })
    }
    return (
        <SidebarWidget
            variant="history"
            title={t('instructionsPage.dock.versions')}
            icon={ICONS.HISTORY}
            data-testid="instruction-versions"
            list={{
                groups: items.length > 0 ? [{ id: 'versions', label: '', items }] : [],
                isLoading: model.version > 0 && !model.versions && !model.versionsFailed,
                hasError: model.versionsFailed && items.length === 0,
                errorText: t('instructionsPage.dock.versionsFailed'),
                emptyText: '',
                listAriaLabel: t('instructionsPage.dock.versions'),
                footer: model.instructionId && model.version > 0 ? (
                    <Link className={`${styles.cardLink} ${styles.cardFooterLink}`} to={instructionPath(model.instructionId, '/history')} data-testid="instruction-all-versions">
                        {t('instructionsPage.dock.allVersions')}
                    </Link>
                ) : undefined,
                'data-testid': 'instruction-versions-list',
            }}
        />
    )
}

/** The dock's cards: Details always; Usage and Versions once there is a version or a draft. */
function DockCards({ model }: { model: InstructionDockModel }) {
    return (
        <>
            <DetailsCard model={model} />
            {model.version > 0 && <UsageCard model={model} />}
            {(model.version > 0 || model.draftChanges !== null) && model.instructionId && <VersionsCard model={model} />}
        </>
    )
}

/** The desktop dock on the right, collapsing to a rail. */
export default function InstructionDock({ model }: { model: InstructionDockModel }): React.ReactElement {
    const { t } = useTranslation()
    const { isInstructionsDockExpanded, setInstructionsDockExpanded, toggleInstructionsDock } = useLayout()

    if (!isInstructionsDockExpanded) {
        const expand = () => setInstructionsDockExpanded(true)
        return (
            <SidebarRail
                side="right"
                aria-label={t('instructionsPage.dock.label')}
                items={[
                    { id: 'details', icon: ICONS.DOCUMENT_TEXT, label: t('instructionsPage.dock.details'), onClick: expand, testId: 'instruction-dock-rail-details' },
                    { id: 'usage', icon: ICONS.CHAT_BUBBLE, label: t('instructionsPage.dock.usage'), onClick: expand, testId: 'instruction-dock-rail-usage' },
                    { id: 'versions', icon: ICONS.HISTORY, label: t('instructionsPage.dock.versions'), onClick: expand, testId: 'instruction-dock-rail-versions' },
                ]}
                expandLabel={t('layout.rightSidebar.expandSidebar')}
                onExpand={toggleInstructionsDock}
                expandTestId="instruction-dock-expand"
                data-testid="instruction-dock-rail"
            />
        )
    }

    return (
        <aside className={styles.dock} aria-label={t('instructionsPage.dock.label')} data-testid="instruction-dock">
            <SidebarStack data-testid="instruction-dock-cards">
                <DockCards model={model} />
            </SidebarStack>
            <CollapseStrip
                direction="right"
                label={t('layout.rightSidebar.collapseSidebar')}
                onClick={toggleInstructionsDock}
                aria-expanded={true}
                data-testid="instruction-dock-collapse"
            />
        </aside>
    )
}

/** The phone's rows under the sheet, each opening its own page or dialog. */
export function InstructionDockRows({ model }: { model: InstructionDockModel }): React.ReactElement | null {
    const { t } = useTranslation()
    if (!model.instructionId) return null
    const rows: DetailRow[] = [{
        key: 'details',
        icon: ICONS.DOCUMENT_TEXT,
        accent: true,
        title: t('instructionsPage.dock.details'),
        summary: model.version > 0
            ? t('instructionsPage.dock.phoneDetails', { version: model.version, sharing: model.sharing })
            : t('instructionsPage.dock.phoneDetailsNew', { sharing: model.sharing }),
        onClick: model.canShare && model.version > 0 ? model.onManageSharing : undefined,
    }]
    if (model.version > 0) {
        rows.push(
            {
                key: 'usage',
                icon: ICONS.CHAT_BUBBLE,
                accent: false,
                title: t('instructionsPage.dock.usage'),
                summary: usageSummary(t, model.usage),
                to: instructionPath(model.instructionId, '/usage'),
            },
            {
                key: 'versions',
                icon: ICONS.HISTORY,
                accent: false,
                title: t('instructionsPage.dock.versions'),
                summary: model.draftChanges
                    ? t('instructionsPage.dock.changesSince', { count: model.draftChanges, version: model.version })
                    : versionLabel(t, model.version, model.committedAt),
                to: instructionPath(model.instructionId, '/history'),
            },
        )
    }
    return (
        <div className={styles.phoneRows}>
            <DetailRows label={t('instructionsPage.dock.label')} rows={rows} />
        </div>
    )
}
