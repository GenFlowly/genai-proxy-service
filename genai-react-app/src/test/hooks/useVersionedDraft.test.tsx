import { act, renderHook, waitFor } from '@testing-library/react'
import type { Block } from '@genflowly/component-library'
import { useVersionedDraft } from '../../hooks/useVersionedDraft'
import { useAuth } from '../../context/AuthContext'
import * as versioningService from '../../services/versioningService'
import { VersioningError } from '../../services/versioningService'
import { InstructionSnapshot, sameSnapshot } from '../../pages/InstructionsPage/instructionModel'

jest.mock('../../context/AuthContext', () => ({ useAuth: jest.fn() }))
jest.mock('../../services/versioningService', () => ({
    ...jest.requireActual('../../services/versioningService'),
    getDraft: jest.fn(),
    saveDraft: jest.fn(),
    discardDraft: jest.fn(),
    commitDraft: jest.fn(),
    restoreVersion: jest.fn(),
}))

const PART: Block = { type: 'part', partId: 'PRT-1', version: null }
const PUBLISHED: InstructionSnapshot = { name: 'VC', blocks: [{ type: 'text', text: 'You are a VC.' }, PART] }
const EMPTY: InstructionSnapshot = { name: '', blocks: [] }

const mocked = (fn: unknown) => fn as jest.Mock

function draftHook(options: Partial<Parameters<typeof useVersionedDraft<InstructionSnapshot>>[0]> = {}) {
    return renderHook(props => useVersionedDraft<InstructionSnapshot>(props), {
        initialProps: {
            type: 'instructions' as const,
            id: 'INS-1' as string | null,
            published: PUBLISHED,
            publishedVersion: 4,
            same: sameSnapshot,
            delayMs: 10,
            ...options,
        },
    })
}

beforeEach(() => {
    jest.clearAllMocks()
    ;(useAuth as jest.Mock).mockReturnValue({ getAccessTokenSilently: jest.fn().mockResolvedValue('tok') })
    mocked(versioningService.getDraft).mockResolvedValue({ publishedVersion: 4, draft: null })
    mocked(versioningService.saveDraft).mockImplementation(async (_t, _k, _id, req: any) => ({
        publishedVersion: 4, draft: { baseVersion: req.baseVersion, rev: (req.rev ?? 0) + 1, updatedAt: 'now' },
    }))
    mocked(versioningService.commitDraft).mockResolvedValue({ version: 5 })
})

describe('useVersionedDraft with blocks', () => {
    test('opens on the published blocks; same compares blocks, so a pin is a change and a new object is not', async () => {
        const { result } = draftHook()
        await waitFor(() => expect(result.current.snapshot).toBe(PUBLISHED))
        expect(result.current.changed).toBe(false)

        act(() => result.current.update({ ...PUBLISHED, blocks: [{ type: 'text', text: 'You are a VC.' }, { ...PART }] }))
        expect(result.current.changed).toBe(false)

        act(() => result.current.update({ ...PUBLISHED, blocks: [PUBLISHED.blocks[0], { type: 'part', partId: 'PRT-1', version: 2 }] }))
        expect(result.current.changed).toBe(true)
        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS-1', {
            baseVersion: 4, rev: null, snapshot: { name: 'VC', blocks: [PUBLISHED.blocks[0], { type: 'part', partId: 'PRT-1', version: 2 }] },
        }))
    })

    test('a draft behind only by automatic versions is rebaseable, not stale', async () => {
        mocked(versioningService.getDraft).mockResolvedValue({
            publishedVersion: 4, rebaseable: true, draft: { baseVersion: 2, rev: 7, updatedAt: 'now' }, snapshot: { name: 'VC', blocks: [] },
        })
        const { result } = draftHook()
        await waitFor(() => expect(result.current.draftBase).toBe(2))
        expect(result.current.rebaseable).toBe(true)
        expect(result.current.stale).toBe(false)
        expect(result.current.error).toBeNull()
        await act(async () => { await result.current.commit('') })
        expect(versioningService.commitDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS-1', { rev: 7 })
    })

    test('any other gap is stale, says so, and a 409 at commit keeps the refusal with its code', async () => {
        mocked(versioningService.getDraft).mockResolvedValue({
            publishedVersion: 4, draft: { baseVersion: 3, rev: 7, updatedAt: 'now' }, snapshot: { name: 'VC', blocks: [] },
        })
        const onStale = jest.fn()
        const { result } = draftHook({ onStale })
        await waitFor(() => expect(result.current.stale).toBe(true))
        expect(result.current.error).toMatch(/v3|3/)

        mocked(versioningService.commitDraft).mockRejectedValue(new VersioningError('Changed since your draft', 409, 'VERSION_CHANGED_SINCE_DRAFT', { base: '3', current: '4' }))
        let version: number | null = 0
        await act(async () => { version = await result.current.commit('') })
        expect(version).toBeNull()
        expect(onStale).toHaveBeenCalled()
        expect(result.current.commitFailure).toMatchObject({ code: 'VERSION_CHANGED_SINCE_DRAFT', params: { base: '3', current: '4' } })
    })

    test('read-only: nothing is opened, saved or committed', async () => {
        const { result } = draftHook({ enabled: false })
        await waitFor(() => expect(result.current.snapshot).toBe(PUBLISHED))
        act(() => result.current.update(EMPTY))
        expect(result.current.snapshot).toBe(PUBLISHED)
        await act(async () => { await result.current.commit('x') })
        expect(versioningService.getDraft).not.toHaveBeenCalled()
        expect(versioningService.commitDraft).not.toHaveBeenCalled()
    })
})

describe('a new item, made on its first save', () => {
    test('nothing is made while it is blank; the first edit makes it, later edits save as its draft', async () => {
        mocked(versioningService.getDraft).mockResolvedValue({
            publishedVersion: 0, draft: { baseVersion: 0, rev: 1, updatedAt: 'now' }, snapshot: { name: 'Seed', blocks: [{ type: 'text', text: 'Hi' }] },
        })
        const create = jest.fn().mockResolvedValue('INS-NEW')
        const onCreated = jest.fn()
        const { result, rerender } = draftHook({ id: null, published: EMPTY, publishedVersion: 0, create, onCreated })
        await waitFor(() => expect(result.current.snapshot).toBe(EMPTY))

        act(() => result.current.update(EMPTY))
        await new Promise(resolve => setTimeout(resolve, 30))
        expect(create).not.toHaveBeenCalled()

        act(() => result.current.update({ name: 'Seed', blocks: [] }))
        act(() => result.current.update({ name: 'Seed', blocks: [{ type: 'text', text: 'Hi' }] }))
        await waitFor(() => expect(onCreated).toHaveBeenCalledWith('INS-NEW'))
        expect(create).toHaveBeenCalledTimes(1)
        expect(create).toHaveBeenCalledWith({ name: 'Seed', blocks: [{ type: 'text', text: 'Hi' }] })
        expect(result.current.id).toBe('INS-NEW')
        expect(result.current.status).toBe('saved')

        // The draft the server holds is what was sent; what's typed while it was made saves next
        act(() => result.current.update({ name: 'Seed Pitch', blocks: [{ type: 'text', text: 'Hi' }] }))
        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS-NEW', {
            baseVersion: 0, rev: 1, snapshot: { name: 'Seed Pitch', blocks: [{ type: 'text', text: 'Hi' }] },
        }))

        // The page's address catching up doesn't reopen it
        rerender({ type: 'instructions', id: 'INS-NEW', published: EMPTY, publishedVersion: 0, same: sameSnapshot, delayMs: 10, create, onCreated })
        await new Promise(resolve => setTimeout(resolve, 30))
        expect(versioningService.getDraft).toHaveBeenCalledTimes(1)
        expect(result.current.snapshot).toEqual({ name: 'Seed Pitch', blocks: [{ type: 'text', text: 'Hi' }] })

        await act(async () => { await result.current.commit('First version') })
        expect(versioningService.commitDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS-NEW', { rev: 2, message: 'First version' })
    })

    test('a failed first save says so and the next edit tries again', async () => {
        const create = jest.fn().mockRejectedValueOnce(new Error('Create Instruction draft failed: 500')).mockResolvedValue('INS-NEW')
        mocked(versioningService.getDraft).mockResolvedValue({ publishedVersion: 0, draft: { baseVersion: 0, rev: 1, updatedAt: 'now' }, snapshot: null })
        const { result } = draftHook({ id: null, published: EMPTY, publishedVersion: 0, create })
        await waitFor(() => expect(result.current.snapshot).toBe(EMPTY))
        act(() => result.current.update({ name: 'A', blocks: [] }))
        await waitFor(() => expect(result.current.status).toBe('failed'))
        expect(result.current.error).toBe('Create Instruction draft failed: 500')
        act(() => result.current.update({ name: 'AB', blocks: [] }))
        await waitFor(() => expect(result.current.id).toBe('INS-NEW'))
        expect(create).toHaveBeenLastCalledWith({ name: 'AB', blocks: [] })
    })
})

describe('a newer version the server made while nothing is drafted here', () => {
    const V5: InstructionSnapshot = { name: 'VC', blocks: [{ type: 'text', text: 'You are a VC.' }, { type: 'text', text: 'The part, as text.' }] }

    test('the untouched sheet moves to it, with nothing to commit, and a later edit saves against it', async () => {
        const { result, rerender } = draftHook()
        await waitFor(() => expect(result.current.snapshot).toBe(PUBLISHED))

        rerender({ type: 'instructions', id: 'INS-1', published: V5, publishedVersion: 5, same: sameSnapshot, delayMs: 10 })
        await waitFor(() => expect(result.current.snapshot).toBe(V5))
        expect(result.current.changed).toBe(false)
        expect(result.current.hasDraft).toBe(false)
        expect(versioningService.saveDraft).not.toHaveBeenCalled()

        const edited = { ...V5, name: 'VC two' }
        act(() => result.current.update(edited))
        await waitFor(() => expect(versioningService.saveDraft).toHaveBeenCalledWith('tok', 'instructions', 'INS-1', {
            baseVersion: 5, rev: null, snapshot: edited,
        }))
    })

    test('what was typed stays: the newer version does not replace it', async () => {
        const { result, rerender } = draftHook()
        await waitFor(() => expect(result.current.snapshot).toBe(PUBLISHED))
        const typed = { ...PUBLISHED, name: 'VC typed' }
        act(() => result.current.update(typed))

        rerender({ type: 'instructions', id: 'INS-1', published: V5, publishedVersion: 5, same: sameSnapshot, delayMs: 10 })
        expect(result.current.snapshot).toBe(typed)
    })

    test('a saved draft stays: the newer version does not replace it', async () => {
        const saved = { ...PUBLISHED, name: 'VC saved' }
        mocked(versioningService.getDraft).mockResolvedValue({
            publishedVersion: 4, draft: { baseVersion: 4, rev: 2, updatedAt: 'now' }, snapshot: saved,
        })
        const { result, rerender } = draftHook()
        await waitFor(() => expect(result.current.snapshot).toEqual(saved))

        rerender({ type: 'instructions', id: 'INS-1', published: V5, publishedVersion: 5, same: sameSnapshot, delayMs: 10 })
        expect(result.current.snapshot).toEqual(saved)
    })

    test('after a commit, the list still on the old version does not take the sheet back', async () => {
        const { result, rerender } = draftHook()
        await waitFor(() => expect(result.current.snapshot).toBe(PUBLISHED))
        const next = { ...PUBLISHED, name: 'VC next' }
        act(() => result.current.update(next))
        await act(async () => { await result.current.commit('') })

        // A caller that builds its published value inline hands a new object on every render.
        rerender({ type: 'instructions', id: 'INS-1', published: { ...PUBLISHED }, publishedVersion: 4, same: sameSnapshot, delayMs: 10 })
        expect(result.current.snapshot).toBe(next)
        rerender({ type: 'instructions', id: 'INS-1', published: next, publishedVersion: 5, same: sameSnapshot, delayMs: 10 })
        expect(result.current.snapshot).toBe(next)
        expect(result.current.changed).toBe(false)
    })
})
