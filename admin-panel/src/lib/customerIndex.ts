import { IndexKind, IndexKindStatus, IndexStatus, IndexWorker, IndexWorkerRun } from '../models/customers.models'
import { ConfirmOptions } from '../shell/ConfirmContext'
import { dateTime, plural, timeAgo } from './format'

export const INDEX_KINDS: { kind: IndexKind, label: string }[] = [
    { kind: 'conversation', label: 'Conversations' },
    { kind: 'memory', label: 'Memories' },
    { kind: 'instruction', label: 'Instructions' },
    { kind: 'part', label: 'Parts' },
]

const MINUTE_MS = 60 * 1000

const words = (code: string) => code.replace(/_/g, ' ')

/** Each worker and how often it runs, in minutes; one that has missed three runs is late. */
export const INDEX_WORKERS: { worker: IndexWorker, label: string, everyMinutes: number }[] = [
    { worker: 'sweep', label: 'Clean-up', everyMinutes: 30 },
    { worker: 'poll', label: 'Batch jobs', everyMinutes: 10 },
    { worker: 'embed_pending', label: 'Waiting items', everyMinutes: 5 },
]

/** "12 waiting · 340 at the provider · 2 overdue · 1 given up", or that nothing waits. */
export function kindText(status: IndexKindStatus | undefined): string {
    if (!status) return 'Unknown'
    const parts = [
        [status.pending, 'waiting'],
        [status.submitted, 'at the provider'],
        [status.overdue, 'overdue'],
        [status.parked, 'given up'],
    ] as const
    return parts.filter(([count]) => count > 0).map(([count, what]) => `${count.toLocaleString('en-US')} ${what}`).join(' · ') || 'Nothing waiting'
}

/** A code as words: "key_rejected" is a reason of the provider's, a class name one of the vector database's. */
export function holdText(hold: IndexStatus['holds'][number]): string {
    const isProvider = /^[a-z0-9_]+$/.test(hold.code)
    const reason = isProvider ? `Provider: ${words(hold.code)}` : `Vector database: ${hold.code}`
    return `${reason} · next try ${dateTime(hold.until)}`
}

function isLate(run: IndexWorkerRun, everyMinutes: number, askedAt: string): boolean {
    return Date.parse(askedAt) - Date.parse(run.at) > 3 * everyMinutes * MINUTE_MS
}

const isBad = (run: IndexWorkerRun | null | undefined, everyMinutes: number, askedAt: string): boolean =>
    !!run && (run.result === 'failed' || run.result === 'not_configured' || isLate(run, everyMinutes, askedAt))

/** "ran 12 min ago", "failed 5 min ago: postgres unavailable", "hasn't run yet". */
export function workerText(run: IndexWorkerRun | null | undefined): string {
    if (!run) return 'hasn’t run yet'
    const code = run.code ? `: ${words(run.code)}` : ''
    const what = run.result === 'failed' ? 'failed' : run.result === 'not_configured' ? 'wasn’t set up' : 'ran'
    return `${what} ${timeAgo(run.at)}${code}`
}

/** Whether something here won't get done by itself, or not in time. */
export function needsALook(status: IndexStatus): boolean {
    return INDEX_KINDS.some(({ kind }) => (status.kinds[kind]?.overdue ?? 0) + (status.kinds[kind]?.parked ?? 0) > 0)
        || status.holds.length > 0
        || INDEX_WORKERS.some(({ worker, everyMinutes }) => isBad(status.workers[worker], everyMinutes, status.at))
}

/** What waits, over all kinds. */
export function waitingText(status: IndexStatus): string | null {
    const waiting = INDEX_KINDS.reduce((sum, { kind }) => sum + (status.kinds[kind]?.pending ?? 0) + (status.kinds[kind]?.submitted ?? 0), 0)
    return waiting > 0 ? plural(waiting, 'item waiting', 'items waiting') : null
}

export function reindexConfirmation(name: string): ConfirmOptions {
    return {
        title: `Reindex ${name}?`,
        message: 'Every conversation, memory, instruction and part is looked at again. What has no vectors yet is embedded on their own key, which their provider charges for. It runs in the background, about an hour for 10,000 items.',
        confirmWord: 'REINDEX',
        confirmLabel: 'Reindex',
        danger: false,
    }
}
