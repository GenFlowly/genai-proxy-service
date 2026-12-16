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

const MINUTE_MS = 60 * 1000
const HOUR_MS = 60 * MINUTE_MS

/** "just now", "12 min ago", "3 h ago", then the date: when something last happened. */
export function timeAgo(iso: string | null | undefined, now: number = Date.now()): string {
    const date = parsed(iso)
    if (!date) return ''
    const elapsed = Math.max(0, now - date.getTime())
    if (elapsed < MINUTE_MS) return 'just now'
    if (elapsed < HOUR_MS) return `${Math.floor(elapsed / MINUTE_MS)} min ago`
    if (elapsed < DAY_MS) return `${Math.floor(elapsed / HOUR_MS)} h ago`
    return shortDate(iso)
}

/** Today's UTC date, "YYYY-MM-DD": usage days and caps count in UTC. */
export function utcToday(now: number = Date.now()): string {
    return new Date(now).toISOString().slice(0, 10)
}

/** [date] ("YYYY-MM-DD") moved by [days] UTC days. */
export function addUtcDays(date: string, days: number): string {
    const moved = new Date(`${date}T00:00:00Z`)
    moved.setUTCDate(moved.getUTCDate() + days)
    return moved.toISOString().slice(0, 10)
}

/** The days from [from] to [to] ("YYYY-MM-DD"), both included. */
export function utcDaysBetween(from: string, to: string): number {
    return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS) + 1
}

/** A UTC date ("YYYY-MM-DD") as text, read in UTC so it never shifts a day: "Dec 12", or with [options]. */
export function utcDateText(date: string, options: Intl.DateTimeFormatOptions = { month: 'short', day: 'numeric' }): string {
    const value = new Date(`${date}T00:00:00Z`)
    return Number.isNaN(value.getTime()) ? date : value.toLocaleDateString(undefined, { ...options, timeZone: 'UTC' })
}

/**
 * Dollars as the panel shows them. Costs run to fractions of a cent, so under $1 up to four
 * decimals stay ("$0.16", "$0.0034"); from $1 a normal price ("$1,284.50").
 */
export function usd(value: number): string {
    return new Intl.NumberFormat('en-US', {
        style: 'currency',
        currency: 'USD',
        minimumFractionDigits: 2,
        maximumFractionDigits: Math.abs(value) < 1 ? 4 : 2,
    }).format(value)
}

/** A chart's dollar label: under a cent keeps two significant digits, so a tiny bar never reads "$0.00". */
export function chartUsd(value: number): string {
    if (value === 0) return '$0'
    if (Math.abs(value) >= 0.01) return usd(value)
    return new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumSignificantDigits: 2 }).format(value)
}

/** "1 key", "3 keys". */
export function plural(count: number, one: string, many: string): string {
    return `${count.toLocaleString('en-US')} ${count === 1 ? one : many}`
}
