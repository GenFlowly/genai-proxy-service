import { endpoints } from '../config/endpoints'
import { apiFetch } from '../api/client'

export type ReportStatus = 'OPEN' | 'RESOLVED'
export type ReportAction = 'DISMISS' | 'MAKE_PRIVATE' | 'RESOLVE'

export interface ContentReport {
    entityId: string
    entityType: 'CONVERSATION' | 'INSTRUCTION' | 'PART'
    messageId?: string | null
    title?: string | null
    ownerCustomerId?: string | null
    ownerUsername?: string | null
    reporterCustomerId: string
    reporterUsername?: string | null
    reason: 'SPAM' | 'HARASSMENT' | 'HATE' | 'SEXUAL' | 'VIOLENCE' | 'ILLEGAL' | 'OTHER'
    details?: string | null
    contentSnapshot: string
    status: ReportStatus
    createdAt: string
    resolvedAt?: string | null
    resolvedBy?: string | null
    resolution?: 'DISMISSED' | 'MADE_PRIVATE' | 'RESOLVED' | null
    resolutionNote?: string | null
}

export interface ListContentReportsResponse {
    reports: ContentReport[]
    nextCursor?: string | null
    openCount: number
}

export function listContentReports(
    status: ReportStatus,
    cursor: string | null,
    limit = 25
): Promise<ListContentReportsResponse> {
    const query = new URLSearchParams({ status, limit: String(limit), ...(cursor ? { cursor } : {}) })
    return apiFetch<ListContentReportsResponse>(`${endpoints.adminReports}?${query}`)
}

export async function resolveContentReport(report: ContentReport, action: ReportAction, note: string): Promise<void> {
    await apiFetch(endpoints.adminReport(report.entityId, report.reporterCustomerId), {
        method: 'POST',
        body: { action, ...(note.trim() ? { note: note.trim() } : {}) },
    })
}
