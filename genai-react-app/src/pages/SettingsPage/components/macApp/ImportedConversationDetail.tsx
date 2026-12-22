import React, { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import {
    PillButton,
    SettingsCard,
    StatusPill,
    formatServerDateTime,
    formatUsd,
} from '@genflowly/component-library'
import { useToast } from '../../../../context/ToastContext'
import {
    MacAgentDataBridge,
    MacConversationDetail,
    MacConversationEvent,
    MacTurn,
} from '../../../../utils/macBridge'
import { ICONS } from '../../../../constants/icons'
import { vendorLabel } from './agentDataShared'
import styles from './MacAppPages.module.scss'

/** How many turns and events one bridge call brings. */
const WINDOW = 200
/** A turn longer than this is clamped until Show more. */
const CLAMP_CHARS = 1200
/** How much of a command's output the page shows. */
const OUTPUT_CHARS = 2000

export interface TimelineTurn {
    turn: MacTurn
    /** What the agent did after this turn and before the next. */
    events: MacConversationEvent[]
}

export interface Timeline {
    turns: TimelineTurn[]
    /** Events that fall after the last turn, or can't be placed by time. */
    trailing: MacConversationEvent[]
}

const timeOf = (at: string | null): number => (at ? Date.parse(at) : NaN)

/**
 * Turns in order, each with the events that happened between it and the next
 * turn. Events are placed by time when both they and the turns carry one;
 * otherwise all of them follow the turns.
 */
export function buildTimeline(turns: MacTurn[], events: MacConversationEvent[]): Timeline {
    const rows: TimelineTurn[] = [...turns].sort((a, b) => a.seq - b.seq).map(turn => ({ turn, events: [] }))
    const trailing: MacConversationEvent[] = []
    const timed = rows.some(row => !Number.isNaN(timeOf(row.turn.at)))
    for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
        const at = timeOf(event.at)
        let placed = -1
        if (timed && !Number.isNaN(at)) {
            for (let i = 0; i < rows.length - 1; i++) {
                const before = timeOf(rows[i].turn.at)
                const after = timeOf(rows[i + 1].turn.at)
                if (!Number.isNaN(before) && before <= at && (Number.isNaN(after) || at < after)) placed = i
            }
        }
        if (placed >= 0) rows[placed].events.push(event)
        else trailing.push(event)
    }
    return { turns: rows, trailing }
}

const asText = (value: unknown): string => (typeof value === 'string' ? value : value == null ? '' : String(value))
const asNumber = (value: unknown): number => (typeof value === 'number' ? value : 0)

function EventLine({ event }: { event: MacConversationEvent }): React.ReactElement | null {
    const { t } = useTranslation()
    const [outputOpen, setOutputOpen] = useState(false)
    const data = event.event
    const key = 'settingsPage.importedConversations'

    switch (data.type) {
        case 'command': {
            const command = asText(data.command)
            if (data.status === 'started') return null
            if (data.status === 'refused') {
                return <li className={styles.eventLine} data-testid="imported-event-command-refused">{t(`${key}.event_refused`, { command })}</li>
            }
            const exitCode = asNumber(data.exitCode)
            const output = asText(data.output)
            return (
                <li className={styles.eventLine} data-testid="imported-event-command">
                    <code className={styles.command}>$ {command}</code>
                    <StatusPill kind={exitCode === 0 ? 'ok' : 'warn'}>{t(`${key}.event_exit`, { code: exitCode })}</StatusPill>
                    {output && (
                        <button
                            type="button"
                            className={styles.textToggle}
                            onClick={() => setOutputOpen(open => !open)}
                            data-testid="imported-event-output-toggle"
                        >
                            {t(outputOpen ? `${key}.event_hideOutput` : `${key}.event_output`)}
                        </button>
                    )}
                    {outputOpen && <pre className={styles.output} data-testid="imported-event-output">{output.slice(0, OUTPUT_CHARS)}</pre>}
                </li>
            )
        }
        case 'file_read':
            return <li className={styles.eventLine} data-testid="imported-event-file-read">{t(`${key}.event_read`, { path: asText(data.path) })}</li>
        case 'file_edit':
            return <li className={styles.eventLine} data-testid="imported-event-file-edit">{t(`${key}.event_edited`, { path: asText(data.path) })}</li>
        case 'tool': {
            const tool = asText(data.tool)
            const text = asText(data.text)
            const label = data.status === 'refused'
                ? t(`${key}.event_toolRefused`, { tool })
                : data.status === 'failed'
                    ? t(`${key}.event_toolFailed`, { tool })
                    : t(`${key}.event_tool`, { tool })
            return (
                <li className={styles.eventLine} data-testid="imported-event-tool">
                    {text ? `${label}: ${text}` : label}
                </li>
            )
        }
        case 'mcp_call': {
            const text = asText(data.text)
            return (
                <li className={styles.eventLine} data-testid="imported-event-mcp">
                    <span>{t(`${key}.event_mcp`, { server: asText(data.server), tool: asText(data.tool) })}</span>
                    {data.status === 'refused' && <StatusPill kind="warn">{t(`${key}.event_mcpRefused`)}</StatusPill>}
                    {data.status === 'failed' && <StatusPill kind="warn">{t(`${key}.event_mcpFailed`)}</StatusPill>}
                    {text && <span className={styles.eventText}>{text}</span>}
                </li>
            )
        }
        case 'error':
            return <li className={styles.eventLine} data-testid="imported-event-error">{t(`${key}.event_error`, { text: asText(data.text) })}</li>
        case 'usage': {
            const tokens = asNumber(data.inputTokens) + asNumber(data.outputTokens)
            const cost = typeof data.costUsd === 'number' ? formatUsd(data.costUsd) : ''
            return (
                <li className={styles.eventLine} data-testid="imported-event-usage">
                    {cost
                        ? t(`${key}.event_usageCost`, { tokens: tokens.toLocaleString(), cost })
                        : t(`${key}.event_usage`, { tokens: tokens.toLocaleString() })}
                </li>
            )
        }
        case 'final':
            return (
                <li className={styles.eventLine} data-testid="imported-event-final">
                    <span>{t(`${key}.event_final`)}</span>
                    <span className={`${styles.eventText} ${styles.turnText}`}>{asText(data.text)}</span>
                </li>
            )
        case 'message':
            return <li className={styles.eventLine} data-testid="imported-event-message"><span className={styles.eventText}>{asText(data.text)}</span></li>
        default:
            return <li className={styles.eventLine} data-testid="imported-event-other">{data.type}</li>
    }
}

function TurnView({ turn, who }: { turn: MacTurn; who: string }): React.ReactElement {
    const { t } = useTranslation()
    const [expanded, setExpanded] = useState(false)
    const long = turn.text.length > CLAMP_CHARS
    const text = long && !expanded ? `${turn.text.slice(0, CLAMP_CHARS)}…` : turn.text
    return (
        <div className={turn.role === 'user' ? `${styles.turn} ${styles.turnUser}` : styles.turn} data-testid={`imported-turn-${turn.seq}`}>
            <span className={styles.turnWho}>{who}</span>
            <p className={styles.turnText}>{text}</p>
            {long && (
                <button type="button" className={styles.textToggle} onClick={() => setExpanded(open => !open)} data-testid={`imported-turn-toggle-${turn.seq}`}>
                    {t(expanded ? 'settingsPage.importedConversations.showLess' : 'settingsPage.importedConversations.showFull')}
                </button>
            )}
        </div>
    )
}

interface ImportedConversationDetailProps {
    bridge: MacAgentDataBridge
    id: string
    onBack: () => void
}

/** One imported conversation, read turn by turn with what the agent did between turns. */
export function ImportedConversationDetail({ bridge, id, onBack }: ImportedConversationDetailProps): React.ReactElement {
    const { t } = useTranslation()
    const { showToast } = useToast()
    const [detail, setDetail] = useState<MacConversationDetail | null>(null)
    const [loading, setLoading] = useState(true)
    const [failed, setFailed] = useState(false)
    const [gone, setGone] = useState(false)
    // The last seq the page has asked for, and whether a later window came back empty
    const [windowEnd, setWindowEnd] = useState(WINDOW)
    const [exhausted, setExhausted] = useState(false)
    const [loadingMore, setLoadingMore] = useState(false)

    const load = useCallback(async () => {
        try {
            setLoading(true)
            setFailed(false)
            const first = await bridge.importedConversation(id, { from: 1, to: WINDOW })
            if (first) setDetail(first)
            else setGone(true)
            setWindowEnd(WINDOW)
            setExhausted(false)
        } catch (error) {
            console.error(error)
            setFailed(true)
        } finally {
            setLoading(false)
        }
    }, [bridge, id])

    useEffect(() => {
        void load()
    }, [load])

    const loadMore = async () => {
        if (!detail) return
        setLoadingMore(true)
        try {
            const next = await bridge.importedConversation(id, { from: windowEnd + 1, to: windowEnd + WINDOW })
            if (!next) {
                setGone(true)
                return
            }
            if (next.turns.length === 0 && next.events.length === 0) setExhausted(true)
            setDetail(previous => previous ? {
                ...next,
                turns: [...previous.turns, ...next.turns],
                events: [...previous.events, ...next.events],
            } : next)
            setWindowEnd(end => end + WINDOW)
        } catch (error) {
            console.error(error)
            showToast(t('settingsPage.importedConversations.errorToast'))
        } finally {
            setLoadingMore(false)
        }
    }

    const key = 'settingsPage.importedConversations'
    const back = (
        <PillButton
            label={t(`${key}.back`)}
            icon={ICONS.ALT_ARROW_LEFT}
            variant="secondary"
            size="sm"
            onClick={onBack}
            data-testid="imported-back"
        />
    )

    if (loading) {
        return <SettingsCard hint={back} aria-label={t(`${key}.loading`)}><p className={styles.empty}>{t(`${key}.loading`)}</p></SettingsCard>
    }
    if (failed || gone || !detail) {
        return (
            <SettingsCard hint={back} aria-label={t(`${key}.conversationsCard`)} data-testid="imported-detail-error">
                <p className={styles.empty}>{t(gone ? `${key}.gone` : `${key}.loadError`)}</p>
                {!gone && (
                    <div>
                        <PillButton label={t(`${key}.retry`)} variant="secondary" onClick={() => void load()} data-testid="imported-detail-retry" />
                    </div>
                )}
            </SettingsCard>
        )
    }

    const { conversation } = detail
    const agent = vendorLabel(t, conversation.vendor)
    const continueInBuild = async () => {
        if (!bridge.continueInBuild) return
        try {
            await bridge.continueInBuild(id)
        } catch (error) {
            console.error(error)
            showToast(t(`${key}.continueFailed`))
        }
    }
    const timeline = buildTimeline(detail.turns, detail.events)
    const hasMore = !exhausted && (detail.turns.length < detail.turnCount || detail.events.length < detail.eventCount)
    const dates = [
        conversation.startedAt ? t(`${key}.started`, { date: formatServerDateTime(conversation.startedAt) }) : '',
        conversation.endedAt ? t(`${key}.ended`, { date: formatServerDateTime(conversation.endedAt) }) : '',
    ].filter(Boolean).join(' · ')

    return (
        <SettingsCard title={conversation.title || t(`${key}.untitled`)} hint={back} data-testid="imported-detail">
            <div className={styles.detailHeader}>
                <div className={styles.pills}>
                    <StatusPill data-testid="imported-detail-vendor">{agent}</StatusPill>
                    <StatusPill>{t(`${key}.turns`, { count: detail.turnCount })}</StatusPill>
                    <StatusPill>{t(`${key}.events`, { count: detail.eventCount })}</StatusPill>
                    {conversation.model && <StatusPill kind="unset">{conversation.model}</StatusPill>}
                </div>
                {dates && <span className={styles.meta}>{dates}</span>}
                {bridge.continueInBuild && (
                    <div className={styles.detailActions}>
                        <PillButton
                            label={t(`${key}.continueInBuild`)}
                            icon={ICONS.ALT_ARROW_RIGHT}
                            size="sm"
                            onClick={() => void continueInBuild()}
                            data-testid="imported-continue"
                        />
                    </div>
                )}
            </div>
            <div className={styles.timeline} data-testid="imported-timeline">
                {timeline.turns.map(({ turn, events }) => (
                    <React.Fragment key={turn.seq}>
                        <TurnView turn={turn} who={turn.role === 'user' ? t(`${key}.you`) : agent} />
                        {events.length > 0 && (
                            <ul className={styles.events}>
                                {events.map(event => <EventLine key={event.seq} event={event} />)}
                            </ul>
                        )}
                    </React.Fragment>
                ))}
                {timeline.trailing.length > 0 && (
                    <div className={styles.trailing} data-testid="imported-trailing">
                        <p className={styles.trailingTitle}>{t(`${key}.whatItDid`)}</p>
                        <ul className={styles.events}>
                            {timeline.trailing.map(event => <EventLine key={event.seq} event={event} />)}
                        </ul>
                    </div>
                )}
            </div>
            {hasMore && (
                <div className={styles.listFooter}>
                    <PillButton
                        label={t(`${key}.loadMore`)}
                        variant="secondary"
                        size="sm"
                        disabled={loadingMore}
                        onClick={() => void loadMore()}
                        data-testid="imported-load-more"
                    />
                </div>
            )}
        </SettingsCard>
    )
}
