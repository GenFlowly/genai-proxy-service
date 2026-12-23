import React, { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Icon, PillButton, Tooltip } from '@genflowly/component-library'
import { Agent, agentCategory } from '../../../models/agents.models'
import { parseServerDate } from '../../../utils/timeUtils'
import { ICONS } from '../../../constants/icons'
import type { AgentPath, AgentPathChip, AgentPathKind } from './agentPath'
import styles from './AgentTile.module.scss'

/** Tool chips shown before the rest fold into "+N". */
export const SHOWN_TOOL_CHIPS = 4

export type AgentTileAction = 'edit' | 'fork' | 'useTemplate'

/** Where an agent lives, when the page runs in a host: shipped with the app, or made on this Mac. */
export type AgentHome = 'builtIn' | 'thisMac'

/** Edit for your own agents, Fork for System ones, Use template for templates. */
export function tileActionOf(agent: Agent): AgentTileAction {
    if (agent.isTemplate) return 'useTemplate'
    return agent.isSystem ? 'fork' : 'edit'
}

interface AgentTileProps {
    agent: Agent
    path: AgentPath
    /** The one agent Chat runs (pick → own default → System, Conversation agents only). */
    isDefault: boolean
    createdBy: string
    selected: boolean
    onSelect: () => void
    /** Opens the editor at a step; absent where the editor can't open (small screens). */
    onOpenStep?: (stepId: string) => void
    /** The tile action; absent where it can't run (small screens). */
    onAction?: (action: AgentTileAction) => void
    actionBusy?: boolean
    /** Shipped with the app (shown in place of System) or made on this Mac; absent on the website. */
    home?: AgentHome | null
}

const ACCENT: Record<AgentPathKind, string> = {
    llm: styles.accentLlm,
    memory: styles.accentMemory,
    human: styles.accentHuman,
    tools: styles.accentTools,
    forEach: styles.accentForEach,
    loop: styles.accentFlow,
    parallel: styles.accentFlow,
    route: styles.accentFlow,
    folded: '',
    other: '',
}

function LoopMark({ text }: { text?: string }) {
    return (
        <span className={styles.loopMark}>
            <Icon src={ICONS.REFRESH_ICON} size={10} />
            {text}
        </span>
    )
}

function StepChip({
    chip,
    agentName,
    onOpen,
}: {
    chip: AgentPathChip
    agentName: string
    onOpen?: (stepId: string) => void
}) {
    const { t } = useTranslation()
    if (chip.kind === 'folded') {
        return (
            <span
                className={styles.folded}
                title={t('agentsPage.agentTile.foldedHint', { count: chip.hiddenCount })}
                data-testid="agent-tile-folded"
            >
                <span className={styles.foldedTitle}>{chip.title}</span>
                {chip.hiddenToolSteps > 0
                    ? <LoopMark text={String(chip.hiddenToolSteps)} />
                    : <span className={styles.chipLine}>{t('agentsPage.agentTile.hidden')}</span>}
            </span>
        )
    }

    const stacked = chip.kind === 'forEach' || chip.kind === 'parallel'
    const tools = chip.kind === 'llm' && chip.callsTools
    const lineClass = chip.kind === 'forEach'
        ? styles.lineForEach
        : chip.kind === 'loop' || chip.kind === 'parallel' ? styles.lineFlow : ''
    const body = (
        <>
            <span className={styles.chipTitle}>{chip.title}</span>
            <span className={styles.chipDetail}>
                {tools ? (
                    <LoopMark
                        text={chip.toolCount != null
                            ? t('agentsPage.agentTile.toolCount', { count: chip.toolCount })
                            : t('agentsPage.agentTile.toolsUnlisted')}
                    />
                ) : (
                    <>
                        <span className={`${styles.chipLine} ${lineClass}`}>{chip.line}</span>
                        {chip.callsTools && <LoopMark />}
                    </>
                )}
            </span>
        </>
    )
    const className = `${styles.chip} ${ACCENT[chip.kind]} ${stacked ? styles.stacked : ''}`
    if (!onOpen) {
        return <span className={className} data-testid="agent-tile-step">{body}</span>
    }
    return (
        <Tooltip content={t('agentsPage.agentTile.openAtStep')} position="bottom" className={styles.chipTip}>
            <button
                type="button"
                className={`${className} ${styles.chipButton}`}
                aria-label={t('agentsPage.agentTile.openAtStepAriaLabel', { agent: agentName, step: chip.title })}
                onClick={e => {
                    e.stopPropagation()
                    onOpen(chip.id)
                }}
                data-testid="agent-tile-step"
            >
                {body}
            </button>
        </Tooltip>
    )
}

function ToolsRow({ path }: { path: AgentPath }) {
    const { t } = useTranslation()
    const [open, setOpen] = useState(false)
    const rowRef = useRef<HTMLDivElement>(null)

    useEffect(() => {
        if (!open) return
        const close = (e: MouseEvent) => {
            if (!rowRef.current?.contains(e.target as Node)) setOpen(false)
        }
        const escape = (e: KeyboardEvent) => {
            if (e.key === 'Escape') setOpen(false)
        }
        document.addEventListener('mousedown', close)
        document.addEventListener('keydown', escape)
        return () => {
            document.removeEventListener('mousedown', close)
            document.removeEventListener('keydown', escape)
        }
    }, [open])

    if (path.toolChips.length === 0) {
        return (
            <div className={styles.toolsRow} data-testid="agent-tile-tools">
                <span className={styles.toolsLabel}>{t('agentsPage.agentTile.toolsLabel')}</span>
                <span className={styles.toolsLabel}>{t('agentsPage.agentTile.toolsNone')}</span>
            </div>
        )
    }

    const shown = path.toolChips.slice(0, SHOWN_TOOL_CHIPS)
    const hidden = path.toolChips.slice(SHOWN_TOOL_CHIPS)
    return (
        <div ref={rowRef} className={styles.toolsRow} data-testid="agent-tile-tools">
            <span className={styles.toolsLabel}>{t('agentsPage.agentTile.toolsLabel')}</span>
            {shown.map(chip => (
                <span key={chip.id} className={styles.toolChip} data-testid="agent-tile-tool">{chip.label}</span>
            ))}
            {hidden.length > 0 && (
                <button
                    type="button"
                    className={`${styles.moreTools} ${open ? styles.moreToolsOpen : ''}`}
                    aria-expanded={open}
                    aria-label={t('agentsPage.agentTile.moreToolsAriaLabel', { more: hidden.length })}
                    onClick={e => {
                        e.stopPropagation()
                        setOpen(v => !v)
                    }}
                    data-testid="agent-tile-more-tools"
                >
                    {t('agentsPage.agentTile.moreTools', { more: hidden.length })}
                </button>
            )}
            {open && (
                <div
                    className={styles.toolsMenu}
                    role="group"
                    aria-label={t('agentsPage.agentTile.moreToolsTitle')}
                    onClick={e => e.stopPropagation()}
                    data-testid="agent-tile-tools-menu"
                >
                    {hidden.map(chip => (
                        <div key={chip.id} className={styles.toolsMenuItem}>
                            <span className={styles.toolsMenuName}>
                                {chip.id === 'fs' ? t('agentsPage.agentTile.toolFilesCount', { count: 1 }) : chip.label}
                            </span>
                            <span className={styles.toolsMenuCode}>{chip.names.join(', ')}</span>
                        </div>
                    ))}
                    <div className={styles.toolsMenuFooter} data-testid="agent-tile-tools-summary">
                        {t('agentsPage.agentTile.toolsOnSteps', {
                            tools: t('agentsPage.agentTile.toolCount', { count: path.toolNames.length }),
                            count: path.toolStepCount,
                        })}
                    </div>
                </div>
            )}
        </div>
    )
}

/**
 * One agent on the Agents page: what it is (badges, name, creator), its steps
 * in plain words with the tool loop marked, the tools it may call, and how
 * often it ran. Fixed height whatever the agent's size; long paths fold.
 */
export default function AgentTile({
    agent,
    path,
    isDefault,
    createdBy,
    selected,
    onSelect,
    onOpenStep,
    onAction,
    actionBusy,
    home,
}: AgentTileProps): React.ReactElement {
    const { t } = useTranslation()
    const uses = agent.usageCount ?? 0
    const lastUsed = parseServerDate(agent.lastUsedAt ?? undefined)
    const action = tileActionOf(agent)

    return (
        <article
            className={`${styles.tile} ${selected ? styles.selected : ''}`}
            onClick={onSelect}
            data-testid={`agent-tile-${agent.graphId}`}
            data-selected={selected}
        >
            <div className={styles.badges}>
                <span className={styles.badge}>{agentCategory(agent).toLowerCase().replace(/_/g, ' ')}</span>
                {agent.isSystem && !agent.isTemplate && (
                    <span className={`${styles.badge} ${styles.badgeSystem}`} data-testid="agent-tile-system-badge">
                        {t(home === 'builtIn' ? 'agentsPage.agentTile.builtInBadge' : 'agentsPage.agentCard.systemBadge')}
                    </span>
                )}
                {home === 'thisMac' && (
                    <span className={`${styles.badge} ${styles.badgeHome}`} data-testid="agent-tile-home-badge">{t('agentsPage.agentTile.onThisMacBadge')}</span>
                )}
                {isDefault && (
                    <span className={`${styles.badge} ${styles.badgeDefault}`}>{t('agentsPage.agentCard.defaultBadge')}</span>
                )}
                {agent.isTemplate && (
                    <span className={`${styles.badge} ${styles.badgeTemplate}`} data-testid="agent-tile-template-badge">
                        {t('agentsPage.agentTile.templateBadge')}
                    </span>
                )}
            </div>

            <div className={styles.heading}>
                <span className={styles.avatar} aria-hidden="true">🤖</span>
                <div className={styles.headingText}>
                    <h3 className={styles.name}>
                        <button
                            type="button"
                            className={styles.nameButton}
                            aria-pressed={selected}
                            aria-label={t('agentsPage.agentTile.selectAriaLabel', { name: agent.name })}
                            onClick={e => {
                                e.stopPropagation()
                                onSelect()
                            }}
                        >
                            {agent.name}
                        </button>
                    </h3>
                    <span className={styles.createdBy}>{t('agentsPage.agentTile.createdBy', { name: createdBy })}</span>
                </div>
            </div>

            <div className={styles.pathBox} data-testid="agent-tile-path">
                <div className={styles.path}>
                    {path.chips.map(chip => (
                        <React.Fragment key={chip.id}>
                            <StepChip chip={chip} agentName={agent.name} onOpen={onOpenStep} />
                            <span className={styles.connector} aria-hidden="true" />
                        </React.Fragment>
                    ))}
                    <span className={styles.end}>{t('agentsPage.agentTile.end')}</span>
                </div>
                {path.callsTools && (
                    <div className={styles.loopLine} data-testid="agent-tile-loop-line">
                        <LoopMark />
                        <span>{t('agentsPage.agentTile.loopLine', { rounds: path.maxRounds })}</span>
                    </div>
                )}
            </div>

            <ToolsRow path={path} />

            <div className={styles.footer}>
                <span data-testid="agent-tile-usage">
                    {t('agentsPage.agentTile.stepCount', { count: path.stepCount })}
                    {' · '}
                    {uses > 0
                        ? t('agentsPage.agentTile.usedTimes', { count: uses, formatted: uses.toLocaleString() })
                        : t('agentsPage.agentTile.neverUsed')}
                </span>
                <span className={styles.spacer} />
                {onAction && (
                    <PillButton
                        size="sm"
                        variant={action === 'useTemplate' ? 'primary' : 'secondary'}
                        icon={action === 'edit' ? ICONS.EDIT : ICONS.GIT_FORK}
                        iconSize={14}
                        label={t(`agentsPage.agentTile.${action}`)}
                        className={styles.action}
                        disabled={actionBusy}
                        onClick={e => {
                            e.stopPropagation()
                            onAction(action)
                        }}
                        data-testid={`agent-tile-action-${action}`}
                    />
                )}
                {lastUsed && (
                    <span data-testid="agent-tile-last-used">
                        {t('agentsPage.agentTile.lastUsed', {
                            date: lastUsed.toLocaleDateString([], { month: 'short', day: 'numeric' }),
                        })}
                    </span>
                )}
            </div>
        </article>
    )
}
