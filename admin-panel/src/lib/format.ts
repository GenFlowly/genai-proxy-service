/**
 * Dates as the panel shows them, in the viewer's own time zone. Computations (ages, cut-offs)
 * work on UTC milliseconds; only these turn a moment into text.
 */

const DAY_MS = 24 * 60 * 60 * 1000

function parsed(iso: string | null | undefined): Date | null {
    if (!iso) return null
    const date = new Date(iso)
    return Number.isNaN(date.getTime()) ? null : date
}

/** "Dec 12". */
export function shortDate(iso: string | null | undefined): string {
    return parsed(iso)?.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) ?? ''
}

/** "Dec 12, 2026". */
export function longDate(iso: string | null | undefined): string {
    return parsed(iso)?.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }) ?? ''
}

/** "Dec 12, 2026, 14:32". */
export function dateTime(iso: string | null | undefined): string {
    return parsed(iso)?.toLocaleString(undefined, {
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
    }) ?? ''
}

/** "14:32". */
export function timeOfDay(iso: string | null | undefined): string {
    return parsed(iso)?.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' }) ?? ''
}

/** Whole days from [iso] to [now], both as UTC instants; null for an unreadable date. */
export function daysSince(iso: string | null | undefined, now: number = Date.now()): number | null {
    const date = parsed(iso)
    return date ? Math.max(0, Math.floor((now - date.getTime()) / DAY_MS)) : null
}
