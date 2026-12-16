import { useEffect, useMemo, useState } from 'react'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { StatusPill } from '@genflowly/component-library'
import { queries } from '../api/queries'
import {
    ContentReport,
    ReportAction,
    ReportStatus,
    resolveContentReport,
} from '../services/reportsService'
import AdminPage from '../shell/AdminPage'
import { useToast } from '../shell/ToastContext'

const REASON_LABELS: Record<ContentReport['reason'], string> = {
    SPAM: 'Spam',
    HARASSMENT: 'Harassment or bullying',
    HATE: 'Hate or discrimination',
    SEXUAL: 'Sexual content',
    VIOLENCE: 'Violence or threats',
    ILLEGAL: 'Illegal activity',
    OTHER: 'Something else',
}

const RESOLUTION_LABELS: Record<NonNullable<ContentReport['resolution']>, string> = {
    DISMISSED: 'Dismissed',
    MADE_PRIVATE: 'Made private',
    RESOLVED: 'Resolved',
}

const reportKey = (report: ContentReport) => `${report.entityId}/${report.reporterCustomerId}`
const typeLabel = (report: ContentReport) => (report.entityType === 'CONVERSATION' ? 'Conversation' : 'Instruction')
const handle = (username?: string | null, id?: string | null) => (username ? `@${username}` : id ?? 'Unknown')

const KNOWLEDGE = [
    {
        title: 'What this page holds',
        text: 'Content other users reported. Act on each one; the reporter is never shown to the owner.',
    },
]

const ACTION_DONE: Record<ReportAction, string> = {
    DISMISS: 'Report dismissed',
    MAKE_PRIVATE: 'Item made private',
    RESOLVE: 'Report resolved',
}

/** Content people reported, and what an admin does about each report. */
export default function ReportsPage() {
    const queryClient = useQueryClient()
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

    const switchTab = (next: ReportStatus) => {
        setStatus(next)
        setSelectedKey(null)
        setNote('')
    }

    const act = async (action: ReportAction) => {
        if (!selected) return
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

    const loading = list.isPending

    return (
        <AdminPage
            title="Reports"
            subtitle={`${openCount} open`}
            width="wide"
            status={openCount > 0 ? <StatusPill kind="warn">{openCount} open</StatusPill> : undefined}
            knowledge={KNOWLEDGE}
            data-testid="reports-page"
        >
            <section>
                <div className="report-tabs" role="tablist">
                    <button type="button" role="tab" aria-selected={status === 'OPEN'} className={status === 'OPEN' ? 'active' : ''} onClick={() => switchTab('OPEN')}>
                        Open · {openCount}
                    </button>
                    <button type="button" role="tab" aria-selected={status === 'RESOLVED'} className={status === 'RESOLVED' ? 'active' : ''} onClick={() => switchTab('RESOLVED')}>
                        Resolved
                    </button>
                </div>

                {loading && <p>Loading…</p>}
                {!loading && !list.data && <p>The reports could not be loaded.</p>}
                {!loading && list.data && reports.length === 0 && (
                    <p data-testid="reports-empty">{status === 'OPEN' ? 'No open reports.' : 'No resolved reports yet.'}</p>
                )}

                {!loading && reports.length > 0 && (
                    <div className="report-layout">
                        <div className="report-table-wrap">
                            <table className="report-table">
                                <thead>
                                    <tr>
                                        <th>Type</th>
                                        <th>Reason</th>
                                        <th>Item</th>
                                        <th>Owner</th>
                                        <th>Reporter</th>
                                        <th>Received</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    {reports.map((report) => {
                                        const key = reportKey(report)
                                        return (
                                            <tr
                                                key={key}
                                                className={key === shownKey ? 'selected' : ''}
                                                onClick={() => { setSelectedKey(key); setNote('') }}
                                                data-testid={`report-row-${report.entityId}`}
                                            >
                                                <td>{typeLabel(report)}</td>
                                                <td>{REASON_LABELS[report.reason]}</td>
                                                <td className="item-title">{report.title || '(untitled)'}</td>
                                                <td>{handle(report.ownerUsername, report.ownerCustomerId)}</td>
                                                <td>{handle(report.reporterUsername, report.reporterCustomerId)}</td>
                                                <td style={{ whiteSpace: 'nowrap' }}>{new Date(report.createdAt).toLocaleDateString()}</td>
                                            </tr>
                                        )
                                    })}
                                </tbody>
                            </table>
                            {list.hasNextPage && (
                                <div className="report-more">
                                    <button type="button" onClick={() => void list.fetchNextPage()} disabled={list.isFetchingNextPage}>
                                        {list.isFetchingNextPage ? 'Loading…' : 'Load more'}
                                    </button>
                                </div>
                            )}
                        </div>

                        {selected && (
                            <aside className="report-detail" aria-label="Selected report" data-testid="report-detail">
                                <div>
                                    <h3>{REASON_LABELS[selected.reason]}</h3>
                                    <span style={{ color: 'var(--text-muted)' }}>{typeLabel(selected)}</span>
                                </div>
                                <dl>
                                    <dt>Item</dt><dd>{selected.title || '(untitled)'}</dd>
                                    <dt>ID</dt><dd><code>{selected.entityId}</code></dd>
                                    <dt>Owner</dt><dd>{handle(selected.ownerUsername, selected.ownerCustomerId)}</dd>
                                    <dt>Reporter</dt><dd>{handle(selected.reporterUsername, selected.reporterCustomerId)}</dd>
                                    <dt>Received</dt><dd>{new Date(selected.createdAt).toLocaleString()}</dd>
                                    {selected.resolution && (<><dt>Outcome</dt><dd>{RESOLUTION_LABELS[selected.resolution]}</dd></>)}
                                    {selected.resolutionNote && (<><dt>Note</dt><dd>{selected.resolutionNote}</dd></>)}
                                </dl>
                                <div>
                                    <div className="field-label">Reported content, as it was when reported</div>
                                    <div className="report-snapshot" data-testid="report-snapshot">{selected.contentSnapshot}</div>
                                </div>
                                {selected.details && (
                                    <div>
                                        <div className="field-label">Reporter's note</div>
                                        <div data-testid="report-note">{selected.details}</div>
                                    </div>
                                )}
                                {selected.status === 'OPEN' && (
                                    <>
                                        <div>
                                            <label className="field-label" htmlFor="report-resolution">Resolution note</label>
                                            <textarea
                                                id="report-resolution"
                                                placeholder="What you did and why"
                                                value={note}
                                                onChange={(event) => setNote(event.target.value)}
                                            />
                                        </div>
                                        <div className="report-actions">
                                            <button type="button" onClick={() => act('DISMISS')} disabled={acting} data-testid="report-dismiss">Dismiss</button>
                                            <button type="button" className="danger" onClick={() => act('MAKE_PRIVATE')} disabled={acting} data-testid="report-make-private">Make private</button>
                                            <button type="button" className="primary" onClick={() => act('RESOLVE')} disabled={acting} data-testid="report-resolve">Resolve</button>
                                        </div>
                                    </>
                                )}
                            </aside>
                        )}
                    </div>
                )}
            </section>
        </AdminPage>
    )
}
