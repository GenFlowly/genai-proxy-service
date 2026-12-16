import { KeyboardEvent, useEffect, useMemo, useState } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { Icon, PillButton, SettingsCard, StatusPill } from '@genflowly/component-library'
import type { KnowledgeItem } from '@genflowly/component-library'
import { queries } from '../api/queries'
import { ICONS } from '../constants/icons'
import { ContentReport, ReportAction, ReportStatus, resolveContentReport } from '../services/reportsService'
import { handle, REASON_LABELS, reportKey, RESOLUTION_LABELS, typeLabel } from '../lib/reports'
import { dateTime, shortDate } from '../lib/format'
import { EmptyCard, ErrorCard, LoadingCard } from '../components/LoadState'
import AdminPage from '../shell/AdminPage'
import { ConfirmOptions, useConfirm } from '../shell/ConfirmContext'
import { useShell } from '../shell/ShellContext'
import { useToast } from '../shell/ToastContext'
import styles from './ReportsPage.module.css'

const KNOWLEDGE: KnowledgeItem[] = [
    {
        title: 'What this page holds',
        text: 'Content other users reported. Act on each one; the reporter is never shown to the owner.',
    },
    {
        title: 'Make private',
        text: 'Removes every share of the item, so only its owner can open it, and closes every report on it.',
    },
]

const ACTION_DONE: Record<ReportAction, string> = {
    DISMISS: 'Report dismissed',
    MAKE_PRIVATE: 'Item made private',
    RESOLVE: 'Report resolved',
}

/** What each action asks before it runs; the typed word keeps a stray click from closing a report. */
function confirmation(action: ReportAction, report: ContentReport): ConfirmOptions {
    const item = typeLabel(report).toLowerCase()
    switch (action) {
        case 'DISMISS':
            return {
                title: 'Dismiss this report?',
                message: `The report closes and the ${item} stays as it is.`,
                confirmWord: 'DISMISS',
                confirmLabel: 'Dismiss report',
                danger: false,
            }
        case 'MAKE_PRIVATE':
            return {
                title: `Make “${report.title || 'this item'}” private?`,
                message: `Every share of the ${item} is removed, so only its owner can open it, and every report on it closes. Shares cannot be restored from here.`,
                confirmWord: 'PRIVATE',
                confirmLabel: 'Make private',
            }
        case 'RESOLVE':
            return {
                title: 'Resolve this report?',
                message: `The report closes as resolved. Nothing on the ${item} changes from here.`,
                confirmWord: 'RESOLVE',
                confirmLabel: 'Resolve report',
                danger: false,
            }
    }
}

const COLUMNS = ['Type', 'Reason', 'Item', 'Owner', 'Reporter', 'Received']

/** Content people reported, and what an admin does about each report. */
export default function ReportsPage() {
    const queryClient = useQueryClient()
    const confirm = useConfirm()
    const { isPhone } = useShell()
    const { showToast, showError } = useToast()
    const [status, setStatus] = useState<ReportStatus>('OPEN')
    const [selectedKey, setSelectedKey] = useState<string | null>(null)
    const [note, setNote] = useState('')
    const [acting, setActing] = useState(false)
    const list = useInfiniteQuery(queries.reports(status))
    const navCount = useQuery({ ...queries.openReportsCount(), enabled: false })

    const reports = useMemo(() => list.data?.pages.flatMap((page) => page.reports) ?? [], [list.data])
    const latestOpenCount = list.data?.pages[list.data.pages.length - 1]?.openCount
    const openCount = latestOpenCount ?? navCount.data ?? 0

    // The list's count is the newest; the sidebar shows the same number without asking again
    useEffect(() => {
        if (latestOpenCount != null) queryClient.setQueryData(queries.openReportsCount().queryKey, latestOpenCount)
    }, [latestOpenCount, queryClient])

    // The clicked report while it is listed, else the first: a new tab, or the report just acted on
    // leaving the list, moves the selection to the top
    const selected = reports.find((report) => reportKey(report) === selectedKey) ?? reports[0] ?? null
    const shownKey = selected ? reportKey(selected) : null

    const select = (report: ContentReport) => {
        setSelectedKey(reportKey(report))
        setNote('')
    }

    const switchTab = (next: ReportStatus) => {
        setStatus(next)
        setSelectedKey(null)
        setNote('')
    }

    const act = async (action: ReportAction) => {
        if (!selected) return
        if (!(await confirm(confirmation(action, selected)))) return
        setActing(true)
        try {
            await resolveContentReport(selected, action, note)
            showToast(ACTION_DONE[action])
            setNote('')
            // Both tabs' lists change; the open count comes back with the list on screen
            await queryClient.invalidateQueries({
                predicate: (query) => query.queryKey[0] === 'reports' && query.queryKey[1] !== 'open-count',
            })
        } catch (e) {
            showError(e, 'Failed to update the report')
        } finally {
            setActing(false)
        }
    }

    const onRowKey = (event: KeyboardEvent, report: ContentReport) => {
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        select(report)
    }

    const table = (
        <table className={styles.table}>
            <thead>
                <tr>{COLUMNS.map((column) => <th key={column} scope="col">{column}</th>)}</tr>
            </thead>
            <tbody>
                {reports.map((report) => {
                    const key = reportKey(report)
                    return (
                        <tr
                            key={key}
                            className={key === shownKey ? styles.selected : undefined}
                            aria-selected={key === shownKey}
                            tabIndex={0}
                            onClick={() => select(report)}
                            onKeyDown={(event) => onRowKey(event, report)}
                            data-testid={`report-row-${report.entityId}`}
                        >
                            <td>{typeLabel(report)}</td>
                            <td>{REASON_LABELS[report.reason]}</td>
                            <td className={styles.itemCell}>{report.title || '(untitled)'}</td>
                            <td>{handle(report.ownerUsername, report.ownerCustomerId)}</td>
                            <td>{handle(report.reporterUsername, report.reporterCustomerId)}</td>
                            <td>{shortDate(report.createdAt)}</td>
                        </tr>
                    )
                })}
            </tbody>
        </table>
    )

    const phoneList = (
        <div className={styles.phoneList}>
            {reports.map((report, index) => {
                const key = reportKey(report)
                return (
                    <div key={key}>
                        {index > 0 && <div className={styles.divider} />}
                        <button
                            type="button"
                            className={`${styles.phoneRow} ${key === shownKey ? styles.phoneRowSelected : ''}`}
                            aria-pressed={key === shownKey}
                            onClick={() => select(report)}
                            data-testid={`report-row-${report.entityId}`}
                        >
                            <span className={styles.phoneRowText}>
                                <span className={styles.phoneRowTitle}>{REASON_LABELS[report.reason]}</span>
                                <span className={styles.phoneRowMeta}>
                                    {[typeLabel(report), report.title || '(untitled)', handle(report.ownerUsername, report.ownerCustomerId), shortDate(report.createdAt)].join(' · ')}
                                </span>
                            </span>
                            <Icon src={ICONS.ALT_ARROW_RIGHT} size={14} className={styles.chevron} />
                        </button>
                    </div>
                )
            })}
        </div>
    )

    const detail = selected && (
        <SettingsCard
            title={REASON_LABELS[selected.reason]}
            pills={<StatusPill>{typeLabel(selected)}</StatusPill>}
            className={styles.detail}
            data-testid="report-detail"
        >
            <dl className={styles.kv}>
                <dt>Item</dt><dd>{selected.title || '(untitled)'}</dd>
                {!isPhone && (<><dt>ID</dt><dd className={styles.mono}>{selected.entityId}</dd></>)}
                <dt>Owner</dt><dd>{handle(selected.ownerUsername, selected.ownerCustomerId)}</dd>
                <dt>Reporter</dt><dd>{handle(selected.reporterUsername, selected.reporterCustomerId)}</dd>
                <dt>Received</dt><dd>{dateTime(selected.createdAt)}</dd>
                {selected.resolution && (<><dt>Outcome</dt><dd>{RESOLUTION_LABELS[selected.resolution]}</dd></>)}
                {selected.resolutionNote && (<><dt>Note</dt><dd>{selected.resolutionNote}</dd></>)}
            </dl>
            <span className={styles.fieldLabel}>Reported content, as it was when reported</span>
            <div className={styles.snapshot} data-testid="report-snapshot">{selected.contentSnapshot}</div>
            {selected.details && (
                <>
                    <span className={styles.fieldLabel}>Reporter's note</span>
                    <p className={styles.note} data-testid="report-note">{selected.details}</p>
                </>
            )}
            {selected.status === 'OPEN' && (
                <>
                    <label className={styles.fieldLabel} htmlFor="report-resolution">Resolution note</label>
                    <textarea
                        id="report-resolution"
                        className={styles.textarea}
                        placeholder="What you did and why"
                        value={note}
                        disabled={acting}
                        onChange={(event) => setNote(event.target.value)}
                        data-testid="report-resolution-note"
                    />
                    {isPhone && (
                        <PillButton label="Resolve" size="lg" className={styles.block} onClick={() => void act('RESOLVE')} disabled={acting} data-testid="report-resolve" />
                    )}
                    <div className={`${styles.actions} ${isPhone ? styles.phoneActions : ''}`}>
                        <PillButton label="Dismiss" variant="secondary" size="sm" onClick={() => void act('DISMISS')} disabled={acting} data-testid="report-dismiss" />
                        <PillButton label="Make private" variant="danger" size="sm" onClick={() => void act('MAKE_PRIVATE')} disabled={acting} data-testid="report-make-private" />
                        {!isPhone && (
                            <PillButton label="Resolve" size="sm" className={styles.last} onClick={() => void act('RESOLVE')} disabled={acting} data-testid="report-resolve" />
                        )}
                    </div>
                </>
            )}
        </SettingsCard>
    )

    let body
    if (list.isPending) {
        body = <LoadingCard label="Loading reports…" />
    } else if (list.isError && !list.data) {
        body = <ErrorCard title="The reports could not be loaded" error={list.error} onRetry={() => void list.refetch()} />
    } else if (reports.length === 0) {
        body = status === 'OPEN'
            ? <EmptyCard title="No open reports" text="Reports people send about shared conversations and instructions arrive here." />
            : <EmptyCard title="No resolved reports yet" />
    } else {
        body = (
            <div className={styles.layout}>
                <SettingsCard aria-label={status === 'OPEN' ? 'Open reports' : 'Resolved reports'} flush className={styles.listCard} data-testid="reports-list">
                    {isPhone ? phoneList : <div className={styles.tableScroll}>{table}</div>}
                    {list.hasNextPage && (
                        <div className={styles.more}>
                            <PillButton
                                label={list.isFetchingNextPage ? 'Loading…' : 'Load more'}
                                variant="secondary"
                                size="sm"
                                disabled={list.isFetchingNextPage}
                                onClick={() => void list.fetchNextPage()}
                                data-testid="reports-load-more"
                            />
                        </div>
                    )}
                </SettingsCard>
                {detail}
            </div>
        )
    }

    return (
        <AdminPage
            title="Reports"
            subtitle={`${openCount} open`}
            width="wide"
            status={openCount > 0 ? <StatusPill kind="warn">{openCount} open</StatusPill> : undefined}
            knowledge={KNOWLEDGE}
            legacy={false}
            data-testid="reports-page"
        >
            <div className={styles.tabs} role="tablist" aria-label="Report status">
                <button type="button" role="tab" aria-selected={status === 'OPEN'} className={status === 'OPEN' ? styles.activeTab : styles.tab} onClick={() => switchTab('OPEN')} data-testid="reports-tab-open">
                    Open · {openCount}
                </button>
                <button type="button" role="tab" aria-selected={status === 'RESOLVED'} className={status === 'RESOLVED' ? styles.activeTab : styles.tab} onClick={() => switchTab('RESOLVED')} data-testid="reports-tab-resolved">
                    Resolved
                </button>
            </div>
            {body}
        </AdminPage>
    )
}
