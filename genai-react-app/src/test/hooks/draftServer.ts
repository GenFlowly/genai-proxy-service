import { endpoints } from '../../config/endpoints'
import type { DraftSummary } from '../../services/versioningService'

type Snapshot = Record<string, unknown>
type Call = 'read' | 'save' | 'discard' | 'commit' | 'restore'

/** What the network does to a call: its answer is lost after the server did it, or it never got there. */
export type Loss = 'answer' | 'call'

/**
 * One versioned item as the server keeps it, by the rules of its VersioningService: a save, a discard and a commit name
 * the revision they are for, a draft that isn't there has none, and a commit takes the draft away. An item without a
 * version is its draft alone, so it goes with it.
 */
export function draftServer(start: { version: number; snapshot: Snapshot; older?: Record<number, Snapshot>; draft?: { rev: number; baseVersion: number; snapshot: Snapshot } }) {
    const url = `${endpoints.versioning}/instructions/INS-1`
    let version = start.version
    const versions: Record<number, Snapshot> = { ...start.older, [start.version]: start.snapshot }
    let draft: (Pick<DraftSummary, 'rev' | 'baseVersion' | 'restoredFrom'> & { snapshot: Snapshot }) | null = start.draft ?? null
    const calls: Call[] = []
    const losses: Partial<Record<Call, Loss[]>> = {}
    let down = false
    let deleted = false

    const state = () => ({
        publishedVersion: version,
        draft: draft && { baseVersion: draft.baseVersion, rev: draft.rev, updatedAt: 'now', restoredFrom: draft.restoredFrom ?? null },
        // The server keeps an item in a form of its own: here, the keys the other way round.
        snapshot: draft && Object.fromEntries(Object.entries(draft.snapshot).reverse()),
    })
    const answer = (status: number, body: unknown) => {
        const response = {
            ok: status < 400, status, statusText: '', headers: { get: () => null }, json: async () => body, clone: () => response,
        }
        return response
    }
    const refuse = (status: number, code: string) => answer(status, { code, error: code })
    const changed = () => refuse(409, 'VERSION_DRAFT_CHANGED')

    const serve: Record<Call, (body: any, query: URLSearchParams) => ReturnType<typeof answer>> = {
        read: () => answer(200, state()),
        save: body => {
            if ((draft?.rev ?? null) !== body.rev) return changed()
            draft = { baseVersion: body.baseVersion, rev: (draft?.rev ?? 0) + 1, snapshot: body.snapshot, restoredFrom: draft?.restoredFrom }
            return answer(200, state())
        },
        discard: (_body, query) => {
            const rev = query.get('rev')
            if (rev !== null && draft?.rev !== Number(rev)) return changed()
            draft = null
            return answer(200, state())
        },
        commit: body => {
            if (!draft) return refuse(400, 'VERSION_NOTHING_TO_COMMIT')
            if (draft.rev !== body.rev) return changed()
            if (draft.baseVersion !== version) return refuse(409, 'VERSION_CHANGED_SINCE_DRAFT')
            version += 1
            versions[version] = draft.snapshot
            draft = null
            return answer(200, { version })
        },
        restore: body => {
            if ((draft?.rev ?? null) !== body.rev) return changed()
            draft = { baseVersion: version, rev: (draft?.rev ?? 0) + 1, snapshot: versions[body.version], restoredFrom: body.version }
            return answer(200, state())
        },
    }
    const callOf = (path: string, method = 'GET'): Call => {
        if (path.endsWith('/commit')) return 'commit'
        if (path.endsWith('/restore')) return 'restore'
        return method === 'GET' ? 'read' : method === 'PUT' ? 'save' : 'discard'
    }

    global.fetch = jest.fn(async (input: string, init: RequestInit = {}) => {
        if (!String(input).startsWith(url)) throw new Error(`Not a call of the item: ${input}`)
        const [path, query] = String(input).split('?')
        const call = callOf(path, init.method)
        calls.push(call)
        const loss = down ? 'call' : losses[call]?.shift()
        if (loss === 'call') throw new TypeError('Failed to fetch')
        const answered = deleted || (version === 0 && !draft)
            ? refuse(404, 'VERSION_ITEM_NOT_FOUND')
            : serve[call](init.body ? JSON.parse(init.body as string) : null, new URLSearchParams(query))
        if (loss === 'answer') throw new TypeError('Failed to fetch')
        return answered
    }) as unknown as typeof fetch

    return {
        /** The next calls of a kind that the network loses, in order. */
        lose: (call: Call, ...how: Loss[]) => { losses[call] = [...(losses[call] ?? []), ...how] },
        /** Whether nothing gets to the server. */
        down: (value: boolean) => { down = value },
        /** A save from another window. */
        savedElsewhere: (snapshot: Snapshot) => { draft = { baseVersion: version, rev: (draft?.rev ?? 0) + 1, snapshot } },
        /** The item is made, as the first save of a new one does. */
        make: (snapshot: Snapshot) => { draft = { baseVersion: 0, rev: 1, snapshot } },
        discardedElsewhere: () => { draft = null },
        /** The item itself, from another window. */
        deletedElsewhere: () => { deleted = true },
        committedElsewhere: () => serve.commit({ rev: draft?.rev }, new URLSearchParams()),
        count: (call: Call) => calls.filter(made => made === call).length,
        get draft() { return draft },
        get version() { return version },
        published: () => versions[version],
    }
}
