import React, { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CollapseStrip, Icon, PillButton, SidebarRail, SidebarStack, SidebarWidget } from '@genflowly/component-library'
import type { SpecFormat } from '@genflowly/component-library'
import { Agent } from '../../../models/agents.models'
import { formatServerDateOnly, formatServerDateTime } from '../../../utils/timeUtils'
import { ICONS } from '../../../constants/icons'
import type { AgentPath } from './agentPath'
import styles from './AgentDetailsDock.module.scss'

export interface AgentDockActions {
    openInEditor: () => void
    tryIt: () => void
    fork: () => void
    exportSpec: (format: SpecFormat) => void
    /** Only for the account's own agents. */
    remove?: () => void
}

interface AgentDetailsDockProps {
    /** The clicked tile's agent; null until one is clicked. */
    agent: Agent | null
    path: AgentPath | null
    actions: AgentDockActions | null
    busy?: boolean
    expanded: boolean
    onExpandedChange: (expanded: boolean) => void
}

function Row({ label, value, mono, testId }: { label: string; value: React.ReactNode; mono?: boolean; testId?: string }) {
    return (
        <div className={styles.row}>
            <span className={styles.rowLabel}>{label}</span>
            <span className={mono ? styles.rowMono : styles.rowValue} data-testid={testId}>{value}</span>
        </div>
    )
}

/**
 * The Agents page's right dock: the clicked agent's details and what can be
 * done with it. Empty until a tile is clicked; collapses to a 28px rail.
 */
export default function AgentDetailsDock({
    agent,
    path,
    actions,
    busy,
    expanded,
    onExpandedChange,
}: AgentDetailsDockProps): React.ReactElement {
    const { t } = useTranslation()
    const [exportOpen, setExportOpen] = useState(false)

    if (!expanded) {
        return (
            <SidebarRail
                side="right"
                aria-label={t('agentsPage.detailsDock.label')}
                items={[
                    { id: 'details', icon: ICONS.INFO, label: t('agentsPage.detailsDock.title'), onClick: () => onExpandedChange(true), testId: 'agent-dock-rail-details' },
                ]}
                expandLabel={t('agentsPage.detailsDock.expand')}
                onExpand={() => onExpandedChange(true)}
                expandTestId="agent-dock-expand"
                data-testid="agent-dock-rail"
            />
        )
    }

    const uses = agent?.usageCount ?? 0
    const readOnlyNote = agent?.isTemplate
        ? t('agentsPage.detailsDock.templateReadOnly')
        : agent?.isSystem ? t('agentsPage.detailsDock.systemReadOnly') : null

    return (
        <aside className={styles.dock} aria-label={t('agentsPage.detailsDock.label')} data-testid="agent-dock">
            <SidebarStack data-testid="agent-dock-cards">
                <SidebarWidget
                    title={t('agentsPage.detailsDock.title')}
                    icon={ICONS.INFO}
                    actions={agent ? <span className={styles.kind}>{t('agentsPage.detailsDock.kind')}</span> : undefined}
                    data-testid="agent-dock-details"
                >
                    {agent && path ? (
                        <div className={styles.details}>
                            <Row label={t('agentsPage.detailsDock.graphId')} value={agent.graphId} mono testId="agent-dock-graph-id" />
                            <Row label={t('agentsPage.detailsDock.created')} value={formatServerDateOnly(agent.createdAt) || '—'} />
                            <Row label={t('agentsPage.detailsDock.lastUpdated')} value={formatServerDateOnly(agent.updatedAt) || '—'} />
                            <Row
                                label={t('agentsPage.detailsDock.lastUsed')}
                                value={agent.lastUsedAt ? formatServerDateTime(agent.lastUsedAt) : t('agentsPage.detailsDock.never')}
                                testId="agent-dock-last-used"
                            />
                            <Row label={t('agentsPage.detailsDock.timesUsed')} value={uses.toLocaleString()} testId="agent-dock-times-used" />
                            <Row label={t('agentsPage.detailsDock.steps')} value={path.stepCount} testId="agent-dock-steps" />
                            <Row label={t('agentsPage.detailsDock.maxRounds')} value={agent.maxIterations} />
                            <Row label={t('agentsPage.detailsDock.helpers')} value={path.helperCount} testId="agent-dock-helpers" />
                            <p className={styles.note}>{t('agentsPage.detailsDock.testRunsNote')}</p>
                        </div>
                    ) : (
                        <div className={styles.empty} data-testid="agent-dock-empty">
                            <Icon src={ICONS.INFO} size={20} />
                            <span>{t('agentsPage.detailsDock.empty')}</span>
                        </div>
                    )}
                </SidebarWidget>
                {agent && actions && (
                    <SidebarWidget
                        title={t('agentsPage.detailsDock.actionsTitle')}
                        icon={ICONS.EDIT}
                        data-testid="agent-dock-actions"
                    >
                        <div className={styles.actions}>
                            {agent.isTemplate && (
                                <PillButton
                                    size="sm"
                                    variant="primary"
                                    icon={ICONS.GIT_FORK}
                                    iconSize={14}
                                    label={t('agentsPage.detailsDock.useTemplate')}
                                    className={styles.action}
                                    disabled={busy}
                                    onClick={actions.fork}
                                    data-testid="agent-dock-use-template"
                                />
                            )}
                            <PillButton
                                size="sm"
                                variant="secondary"
                                label={t('agentsPage.detailsDock.openInEditor')}
                                className={styles.action}
                                onClick={actions.openInEditor}
                                data-testid="agent-dock-open"
                            />
                            <PillButton
                                size="sm"
                                variant="secondary"
                                label={t('agentsPage.detailsDock.tryIt')}
                                className={styles.action}
                                onClick={actions.tryIt}
                                data-testid="agent-dock-try-it"
                            />
                            {agent.isSystem && !agent.isTemplate && (
                                <PillButton
                                    size="sm"
                                    variant="secondary"
                                    icon={ICONS.GIT_FORK}
                                    iconSize={14}
                                    label={t('agentsPage.detailsDock.fork')}
                                    className={styles.action}
                                    disabled={busy}
                                    onClick={actions.fork}
                                    data-testid="agent-dock-fork"
                                />
                            )}
                            <PillButton
                                size="sm"
                                variant="secondary"
                                label={t('agentsPage.detailsDock.export')}
                                className={styles.action}
                                aria-expanded={exportOpen}
                                onClick={() => setExportOpen(v => !v)}
                                data-testid="agent-dock-export"
                            />
                            {exportOpen && (
                                <div className={styles.exportChoices} data-testid="agent-dock-export-choices">
                                    {(['yaml', 'json'] as SpecFormat[]).map(format => (
                                        <PillButton
                                            key={format}
                                            size="sm"
                                            variant="secondary"
                                            label={t(format === 'yaml' ? 'agentsPage.detailsDock.exportYaml' : 'agentsPage.detailsDock.exportJson')}
                                            className={styles.action}
                                            onClick={() => {
                                                setExportOpen(false)
                                                actions.exportSpec(format)
                                            }}
                                            data-testid={`agent-dock-export-${format}`}
                                        />
                                    ))}
                                </div>
                            )}
                            {actions.remove && (
                                <PillButton
                                    size="sm"
                                    variant="danger"
                                    icon={ICONS.TRASH}
                                    iconSize={14}
                                    label={t('agentsPage.detailsDock.delete')}
                                    className={styles.action}
                                    disabled={busy}
                                    onClick={actions.remove}
                                    data-testid="agent-dock-delete"
                                />
                            )}
                            {readOnlyNote && <span className={styles.readOnly}>{readOnlyNote}</span>}
                        </div>
                    </SidebarWidget>
                )}
            </SidebarStack>
            <CollapseStrip
                direction="right"
                label={t('agentsPage.detailsDock.collapse')}
                onClick={() => onExpandedChange(false)}
                aria-expanded={true}
                data-testid="agent-dock-collapse"
            />
        </aside>
    )
}
