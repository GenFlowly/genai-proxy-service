import { ContentReport } from '../services/reportsService'

export const REASON_LABELS: Record<ContentReport['reason'], string> = {
    SPAM: 'Spam',
    HARASSMENT: 'Harassment or bullying',
    HATE: 'Hate or discrimination',
    SEXUAL: 'Sexual content',
    VIOLENCE: 'Violence or threats',
    ILLEGAL: 'Illegal activity',
    OTHER: 'Something else',
}

export const RESOLUTION_LABELS: Record<NonNullable<ContentReport['resolution']>, string> = {
    DISMISSED: 'Dismissed',
    MADE_PRIVATE: 'Made private',
    RESOLVED: 'Resolved',
}

/** A report's identity: one report per item and reporter. */
export const reportKey = (report: ContentReport) => `${report.entityId}/${report.reporterCustomerId}`

const TYPE_LABELS: Record<ContentReport['entityType'], string> = {
    CONVERSATION: 'Conversation',
    INSTRUCTION: 'Instruction',
    PART: 'Part',
}

export const typeLabel = (report: ContentReport) => TYPE_LABELS[report.entityType]

/** "@username", else the customer id. */
export const handle = (username?: string | null, id?: string | null) => (username ? `@${username}` : id ?? 'Unknown')

/** The longest-waiting of [reports], by when each arrived. */
export function oldestReport(reports: ContentReport[]): ContentReport | null {
    let oldest: ContentReport | null = null
    for (const report of reports) {
        if (!oldest || Date.parse(report.createdAt) < Date.parse(oldest.createdAt)) oldest = report
    }
    return oldest
}
