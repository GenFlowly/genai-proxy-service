import React from 'react'
import { render } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { QueryClientProvider } from '@tanstack/react-query'
import { queryClient } from '../../../queryClient'
import { EdgeSwipeProvider } from '../../../context/EdgeSwipeContext'
import { LayoutProvider } from '../../../context/LayoutContext'
import { CustomerMemory, MemoryChange, MemoryUsagePage } from '../../../models/memory.models'

export const PROJECTS = [
    { projectId: 'PRJa', name: 'Market research', createdAt: 't', updatedAt: 't' },
    { projectId: 'PRJb', name: 'Client dashboard', createdAt: 't', updatedAt: 't' },
]

export function memory(id: string, text: string, overrides: Partial<CustomerMemory> = {}): CustomerMemory {
    return {
        memoryId: id,
        text,
        kind: 'CORE',
        category: 'work',
        sourceType: 'CONVERSATION',
        createdAt: '2026-10-01T10:00:00Z',
        updatedAt: '2026-10-01T10:00:00Z',
        placements: [{ projectId: null, kind: 'CORE' }],
        version: 1,
        tracked: true,
        hitCount: 0,
        ...overrides,
    }
}

export interface FakeCall {
    method: string
    path: string
    query: URLSearchParams
    body: any
}

interface FakeDraft {
    baseVersion: number
    rev: number
    updatedAt: string
    restoredFrom?: number | null
    snapshot: { text: string; placements: CustomerMemory['placements'] }
}

const REASON: Record<string, string> = {
    LEARNED: 'LEARNED', UPDATED: 'LEARNED', ADDED_BY_YOU: 'CREATED', EDITED_BY_YOU: 'COMMITTED',
    MOVED: 'MOVED', COPIED: 'COPIED', REMOVED_FROM_PROJECT: 'REMOVED_FROM_PROJECT', LEGACY: 'BASELINE',
}

/**
 * An in-memory stand-in for the memory API behind fetchWithRetry, recording
 * every call. Paths are decoded, so "MEM%23x" reads as "MEM#x". Every change
 * is a version, as in the versioning system, which it serves too.
 */
export class FakeMemoryApi {
    memories: CustomerMemory[] = []
    changes: Record<string, MemoryChange[]> = {}
    usage: Record<string, MemoryUsagePage[]> = {}
    drafts: Record<string, FakeDraft> = {}
    messages: Record<string, Record<number, string>> = {}
    calls: FakeCall[] = []
    failList = false
    refuseWith: number | null = null
    /** The server's notice about the list (MEMORY_NEEDS_KEY on a Mac with no key). */
    notice: { code: string } | null = null

    private changesOf(current: CustomerMemory): MemoryChange[] {
        return this.changes[current.memoryId] ?? [
            { changeId: 'v1', type: 'LEARNED', createdAt: current.createdAt, version: 1, text: current.text },
        ]
    }

    /** Each version's text, worked forward through the changes. */
    private textOf(current: CustomerMemory, version: number): string {
        let text = ''
        for (const change of this.changesOf(current)) {
            text = change.text ?? text
            if (change.version === version) return text
        }
        return current.text
    }

    private versioning(id: string, rest: string, method: string, body: any, query: URLSearchParams) {
        const ok = (data: unknown) => ({ ok: true, status: 200, statusText: 'OK', json: async () => data })
        const refuse = (status: number, error: string, code?: string, params?: Record<string, string>) =>
            ({ ok: false, status, statusText: 'Error', json: async () => ({ error, ...(code ? { code, params: params ?? {} } : {}) }) })
        const current = this.memories.find(m => m.memoryId === id)
        if (!current) return refuse(404, 'Not found')
        const draft = this.drafts[id]
        const draftState = () => ({
            publishedVersion: current.version,
            draft: draft ? { baseVersion: draft.baseVersion, rev: draft.rev, updatedAt: draft.updatedAt, restoredFrom: draft.restoredFrom ?? null } : null,
            snapshot: draft?.snapshot ?? null,
        })
        if (rest === '/versions' && method === 'GET') {
            const versions = [...this.changesOf(current)].reverse().map(change => ({
                version: change.version!,
                createdAt: change.createdAt,
                authorId: change.type === 'LEARNED' || change.type === 'UPDATED' ? 'System' : 'CU1',
                authorName: change.type === 'LEARNED' || change.type === 'UPDATED' ? undefined : 'nkrt',
                reason: REASON[change.type] ?? 'COMMITTED',
                message: this.messages[id]?.[change.version!],
                details: {},
            }))
            return ok({ type: 'memories', entityId: id, publishedVersion: current.version, versions, nextBefore: null, draft: draftState().draft })
        }
        const version = rest.match(/^\/versions\/(\d+)$/)
        if (version && method === 'GET') {
            const n = Number(version[1])
            return ok({ summary: { version: n }, snapshot: { text: this.textOf(current, n), placements: current.placements }, text: this.textOf(current, n) })
        }
        if (rest === '/draft' && method === 'GET') return ok(draftState())
        if (rest === '/draft' && method === 'PUT') {
            if ((draft?.rev ?? null) !== body.rev) return refuse(409, 'Your draft was saved somewhere else.', 'VERSION_DRAFT_CHANGED')
            this.drafts[id] = { baseVersion: body.baseVersion, rev: (body.rev ?? 0) + 1, updatedAt: 'now', restoredFrom: draft?.restoredFrom, snapshot: body.snapshot }
            return ok({ ...draftState(), draft: { baseVersion: body.baseVersion, rev: (body.rev ?? 0) + 1, updatedAt: 'now' }, snapshot: body.snapshot })
        }
        if (rest === '/draft' && method === 'DELETE') {
            delete this.drafts[id]
            return ok({ publishedVersion: current.version, draft: null, snapshot: null })
        }
        if (rest === '/restore' && method === 'POST') {
            this.drafts[id] = {
                baseVersion: current.version, rev: (draft?.rev ?? 0) + 1, updatedAt: 'now', restoredFrom: body.version,
                snapshot: { text: this.textOf(current, body.version), placements: current.placements },
            }
            return ok({ publishedVersion: current.version, draft: { baseVersion: current.version, rev: this.drafts[id].rev, updatedAt: 'now', restoredFrom: body.version }, snapshot: this.drafts[id].snapshot })
        }
        if (rest === '/commit' && method === 'POST') {
            if (this.refuseWith) return refuse(this.refuseWith, 'v9 was committed after your draft started from v1. Restore v9 or discard your draft to continue.', 'VERSION_CHANGED_SINCE_DRAFT', { base: '1', current: '9' })
            if (!draft || draft.rev !== body.rev) return refuse(409, 'Your draft was saved somewhere else.', 'VERSION_DRAFT_CHANGED')
            const next = current.version + 1
            const text = draft.snapshot.text.trim()
            this.changes[id] = [...this.changesOf(current), {
                changeId: `v${next}`, type: 'EDITED_BY_YOU', createdAt: '2026-12-08T09:00:00Z', version: next,
                ...(text !== current.text ? { text, previousText: current.text } : {}),
            }]
            if (body.message) this.messages[id] = { ...this.messages[id], [next]: body.message }
            this.memories = this.memories.map(m => (m.memoryId === id ? { ...m, text, placements: draft.snapshot.placements, version: next } : m))
            delete this.drafts[id]
            return ok({ version: next })
        }
        return refuse(405, 'No such call')
    }

    handle = async (url: string, init: RequestInit = {}) => {
        const parsed = new URL(url)
        const method = (init.method ?? 'GET').toUpperCase()
        const path = decodeURIComponent(parsed.pathname.replace(/^\/api\/v1/, ''))
        const body = init.body ? JSON.parse(String(init.body)) : undefined
        this.calls.push({ method, path, query: parsed.searchParams, body })
        const ok = (data: unknown) => ({ ok: true, status: 200, statusText: 'OK', json: async () => data })
        const fail = (status: number) => ({ ok: false, status, statusText: 'Error', json: async () => ({ error: `status ${status}` }) })

        if (path === '/projects') return ok({ projects: PROJECTS })
        const versioned = path.match(/^\/versioning\/memories\/(MEM#[^/]+)(\/.*)$/)
        if (versioned) return this.versioning(versioned[1], versioned[2], method, body, parsed.searchParams)
        if (path === '/memories' && method === 'GET') return this.failList ? fail(500) : ok({ memories: this.memories, ...(this.notice && { notice: this.notice }) })
        if (path === '/memories' && method === 'POST') {
            const created = memory('MEM#new', body.text, {
                sourceType: 'USER',
                category: null,
                placements: [{ projectId: body.projectId, kind: body.kind }],
                kind: body.kind,
            })
            this.memories = [created, ...this.memories]
            return ok({ memory: created })
        }
        if (path === '/memories' && method === 'DELETE') {
            const deleted = this.memories.length
            this.memories = []
            return ok({ deleted })
        }
        const match = path.match(/^\/memories\/(MEM#[^/]+)(?:\/(move|copy|usage))?$/)
        if (!match) return fail(404)
        if (this.refuseWith && method !== 'GET') return fail(this.refuseWith)
        const [, id, action] = match
        const current = this.memories.find(m => m.memoryId === id)
        if (!current) return fail(404)
        const replace = (next: CustomerMemory) => {
            this.memories = this.memories.map(m => (m.memoryId === id ? next : m))
            return ok({ memory: next })
        }
        if (action === 'usage') {
            const pages = this.usage[id] ?? [{ items: [], total: current.hitCount }]
            const index = parsed.searchParams.get('cursor') ? Number(parsed.searchParams.get('cursor')) : 0
            return ok(pages[index])
        }
        if (action === 'move') {
            const target = { projectId: body.toProjectId, kind: body.kind }
            const placements = body.toProjectId == null || body.fromProjectId == null
                ? [target]
                : [...current.placements.filter(p => p.projectId !== body.fromProjectId && p.projectId !== body.toProjectId), target]
            return replace({ ...current, placements, kind: placements[0].kind })
        }
        if (action === 'copy') {
            return replace({ ...current, placements: [...current.placements, { projectId: body.toProjectId, kind: body.kind }] })
        }
        if (method === 'GET') {
            const changes = this.changesOf(current)
            return ok({
                memory: current,
                versions: changes.map(c => ({ ...c, text: this.textOf(current, c.version!) })).sort((a, b) => (b.version ?? 0) - (a.version ?? 0)),
                changes: [...changes].reverse(),
            })
        }
        if (method === 'PUT') {
            if (body.baseVersion !== current.version) return fail(409)
            return replace({ ...current, text: body.text, version: current.version + 1 })
        }
        if (method === 'DELETE') {
            const projectId = parsed.searchParams.get('projectId')
            if (projectId && current.placements.length > 1) {
                replace({ ...current, placements: current.placements.filter(p => p.projectId !== projectId) })
                return ok({ status: 'success', deleted: false })
            }
            this.memories = this.memories.filter(m => m.memoryId !== id)
            return ok({ status: 'success', deleted: true })
        }
        return fail(405)
    }

    last(method: string): FakeCall | undefined {
        return [...this.calls].reverse().find(call => call.method === method)
    }
}

function LocationProbe() {
    const location = useLocation()
    return <div data-testid="location">{location.pathname + location.search}</div>
}

/** Renders the memory routes at [path] with the app's query client and a real layout context. */
export function renderMemoryRoutes(path: string, routes: React.ReactElement) {
    return render(
        <QueryClientProvider client={queryClient}>
            <MemoryRouter initialEntries={[path]}>
                <LayoutProvider>
                    <EdgeSwipeProvider>
                        <Routes>{routes}</Routes>
                        <LocationProbe />
                    </EdgeSwipeProvider>
                </LayoutProvider>
            </MemoryRouter>
        </QueryClientProvider>
    )
}
