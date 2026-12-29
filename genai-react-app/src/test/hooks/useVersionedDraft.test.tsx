import { act, renderHook, waitFor } from '@testing-library/react'
import type { Block } from '@genflowly/component-library'
import { LOOK_AFTER_MS, useVersionedDraft } from '../../hooks/useVersionedDraft'
import { useAuth } from '../../context/AuthContext'
import { setConnectivity } from '../../stores/connectivityStore'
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

describe('a new item whose first save lost its answer (UA-851)', () => {
    const NOT_SAVED = "This isn't saved yet. What you typed is still here."
    const typed = (name: string): InstructionSnapshot => ({ name, blocks: [] })
    const wait = (ms: number) => act(async () => {
        for (let i = 0; i < 20; i++) await Promise.resolve()
        jest.advanceTimersByTime(ms)
        for (let i = 0; i < 20; i++) await Promise.resolve()
    })

    beforeEach(() => {
        jest.useFakeTimers()
        setConnectivity({ internet: true, cloud: true })
    })
    afterEach(() => jest.useRealTimers())

    /** The items the server made. [answers] says what becomes of each create: null is an answer, else the error in its place. */
    const setUp = async (...answers: ('answer' | 'answer lost' | 'call lost' | 'refused')[]) => {
        const made: { id: string; draft: InstructionSnapshot }[] = []
        const lost = () => new VersioningError('Something went wrong.', 502, 'ANSWER_LOST')
        const create = jest.fn(async (first: InstructionSnapshot) => {
            const how = answers.shift() ?? 'answer'
            if (how === 'refused') throw new VersioningError('Too large.', 400, 'VERSION_DRAFT_INVALID')
            if (how === 'call lost') throw lost()
            made.push({ id: `INS-${made.length + 1}`, draft: first })
            if (how === 'answer lost') throw lost()
            return made[made.length - 1].id
        })
        const findCreated = jest.fn(async (sent: InstructionSnapshot) => made.find(item => sameSnapshot(item.draft, sent))?.id ?? null)
        mocked(versioningService.getDraft).mockImplementation(async (_t, _k, id) => ({
            publishedVersion: 0, draft: { baseVersion: 0, rev: 1, updatedAt: 'now' }, snapshot: made.find(item => item.id === id)?.draft,
        }))
        const onCreated = jest.fn()
        const page = draftHook({ id: null, published: EMPTY, publishedVersion: 0, create, findCreated, onCreated })
        await wait(0)
        const type = async (name: string) => {
            act(() => page.result.current.update(typed(name)))
            await wait(10)
        }
        return { ...page, made, create, findCreated, onCreated, type }
    }

    test('it was made: found once a moment later, with what was typed since saved into it', async () => {
        const { result, made, create, findCreated, onCreated, type } = await setUp('answer lost')
        await type('A')
        expect(result.current.status).toBe('failed')
        expect(result.current.error).toBe(NOT_SAVED)
        await type('AB')
        await wait(LOOK_AFTER_MS)

        expect(onCreated).toHaveBeenCalledWith('INS-1')
        expect(result.current.id).toBe('INS-1')
        expect(result.current.error).toBeNull()
        expect(result.current.tryAgain).toBeNull()
        await wait(10)
        expect(versioningService.saveDraft).toHaveBeenLastCalledWith('tok', 'instructions', 'INS-1', { baseVersion: 0, rev: 1, snapshot: typed('AB') })
        expect(made).toHaveLength(1)
        expect(create).toHaveBeenCalledTimes(1)
        expect(findCreated).toHaveBeenCalledTimes(1)
        expect(findCreated).toHaveBeenCalledWith(typed('A'))
    })

    test('it is found without another key pressed', async () => {
        const { result, type } = await setUp('answer lost')
        await type('A')
        await wait(LOOK_AFTER_MS)
        expect(result.current.id).toBe('INS-1')
        expect(result.current.status).toBe('saved')
    })

    test('it was not: looked for once, and not made again however much is typed, until the person asks', async () => {
        const { result, made, create, findCreated, type } = await setUp('call lost')
        for (const name of ['A', 'AB', 'ABC', 'ABCD']) await type(name)
        await wait(LOOK_AFTER_MS)
        await type('ABCDE')
        expect(create).toHaveBeenCalledTimes(1)
        expect(findCreated).toHaveBeenCalledTimes(1)
        expect(result.current.id).toBeNull()
        expect(result.current.snapshot).toEqual(typed('ABCDE'))
        expect(result.current.status).toBe('failed')
        expect(result.current.error).toBe(NOT_SAVED)

        act(() => result.current.tryAgain!())
        await wait(0)
        expect(made).toEqual([{ id: 'INS-1', draft: typed('ABCDE') }])
        expect(result.current.id).toBe('INS-1')
        expect(result.current.error).toBeNull()
    })

    test('asked before the look: the item is found, and not made twice', async () => {
        const { result, made, type } = await setUp('answer lost')
        await type('A')
        act(() => result.current.tryAgain!())
        await wait(0)
        expect(result.current.id).toBe('INS-1')
        expect(made).toHaveLength(1)
    })

    test('the look itself fails: it is no answer, so the next pause looks again, and nothing is made', async () => {
        const { result, made, findCreated, type } = await setUp('answer lost')
        findCreated.mockRejectedValueOnce(new TypeError('Failed to fetch'))
        await type('A')
        await type('AB')
        expect(result.current.status).toBe('failed')
        expect(result.current.error).toBe(NOT_SAVED)
        await type('ABC')
        expect(result.current.id).toBe('INS-1')
        expect(made).toHaveLength(1)
    })

    test('no connection: it is looked for when that is back', async () => {
        const { result, findCreated, type } = await setUp('answer lost')
        setConnectivity({ internet: false, cloud: false })
        await type('A')
        await wait(LOOK_AFTER_MS)
        expect(findCreated).not.toHaveBeenCalled()
        setConnectivity({ internet: true, cloud: true })
        await wait(0)
        await wait(LOOK_AFTER_MS)
        expect(result.current.id).toBe('INS-1')
    })

    test('the page is left: nothing is looked for or opened any more', async () => {
        const { unmount, findCreated, onCreated, type } = await setUp('answer lost')
        setConnectivity({ internet: false, cloud: false })
        await type('A')
        unmount()
        setConnectivity({ internet: true, cloud: true })
        await wait(0)
        await wait(LOOK_AFTER_MS)
        expect(findCreated).not.toHaveBeenCalled()
        expect(onCreated).not.toHaveBeenCalled()
    })

    test('made and answered, but its draft could not be read: read again, not made again', async () => {
        const { result, create, findCreated, type } = await setUp()
        mocked(versioningService.getDraft).mockRejectedValueOnce(new TypeError('Failed to fetch'))
        await type('A')
        expect(result.current.status).toBe('failed')
        await type('AB')
        expect(result.current.id).toBe('INS-1')
        expect(create).toHaveBeenCalledTimes(1)
        expect(findCreated).not.toHaveBeenCalled()
    })

    test('refused with a reason: nothing was made, so the next edit is sent, or the same when asked', async () => {
        const { result, create, findCreated, type } = await setUp('refused', 'refused')
        await type('A')
        expect(result.current.error).toBe('Too large.')
        await type('AB')
        expect(create).toHaveBeenCalledTimes(2)
        act(() => result.current.tryAgain!())
        await wait(0)
        expect(create).toHaveBeenLastCalledWith(typed('AB'))
        expect(result.current.id).toBe('INS-1')
        expect(findCreated).not.toHaveBeenCalled()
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
