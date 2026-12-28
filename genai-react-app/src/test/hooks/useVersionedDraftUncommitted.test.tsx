import { act } from '@testing-library/react'
import { LOST, Note, OUTAGE, PUBLISHED, endDraftTest, note, open, pass, published4, startDraftTest } from './draftPage'
import { draftServer } from './draftServer'
import { ServerMessageError } from '../../utils/serverMessage'

jest.mock('../../context/AuthContext', () => ({ useAuth: jest.fn() }))

beforeEach(startDraftTest)
afterEach(endDraftTest)

const NOTHING = note('')
/** An item without a version, holding [text], and its page. */
const uncommitted = async (text = 'first') => {
    const server = draftServer({ version: 0, snapshot: NOTHING, draft: { rev: 1, baseVersion: 0, snapshot: note(text) } })
    const onLeftEmpty = jest.fn()
    return { server, onLeftEmpty, page: await open({ published: NOTHING, publishedVersion: 0, onLeftEmpty }) }
}

describe('an item without a version is emptied (UA-861)', () => {
    test('it is still there, and what is typed next is saved into it', async () => {
        const { server, page } = await uncommitted()
        await page.type('')
        expect(server.draft).toMatchObject({ rev: 2, baseVersion: 0, snapshot: NOTHING })
        expect(page.result.current.hasDraft).toBe(true)
        expect(page.result.current.status).toBe('saved')

        await page.type('second')
        expect(server.draft).toMatchObject({ rev: 3, baseVersion: 0, snapshot: note('second') })
        expect(page.result.current.error).toBeNull()
        expect(server.count('discard')).toBe(0)
    })

    test('left that way, it goes, and the page hears of it', async () => {
        const { server, page, onLeftEmpty } = await uncommitted()
        await page.type('')
        page.unmount()
        await pass(1000)
        expect(server.draft).toBeNull()
        expect(onLeftEmpty).toHaveBeenCalledWith('INS-1')
    })

    test('open again before it has gone, it stays, takes what is typed, and goes once that page is left with it empty', async () => {
        const { server, page, onLeftEmpty } = await uncommitted()
        await page.type('')
        page.unmount()
        const again = await open({ published: NOTHING, publishedVersion: 0, onLeftEmpty })
        await pass(OUTAGE)
        expect(server.count('discard')).toBe(0)
        expect(onLeftEmpty).not.toHaveBeenCalled()
        await again.type('second')
        expect(server.draft?.snapshot).toEqual(note('second'))
        expect(again.result.current.error).toBeNull()

        await again.type('')
        again.unmount()
        await pass(1000)
        expect(server.draft).toBeNull()
        expect(onLeftEmpty).toHaveBeenCalledTimes(1)
    })

    test('open on two pages, and one is left: it goes with the last one', async () => {
        const { server, page } = await uncommitted('')
        const other = await open({ published: NOTHING, publishedVersion: 0 })
        page.unmount()
        await pass(1000)
        expect(server.count('discard')).toBe(0)
        other.unmount()
        await pass(1000)
        expect(server.draft).toBeNull()
    })

    test('left before the empty text was saved, it goes too', async () => {
        const { server, page, onLeftEmpty } = await uncommitted()
        await page.type('', 0)
        page.unmount()
        await pass(1000)
        expect(server.draft).toBeNull()
        expect(onLeftEmpty).toHaveBeenCalledTimes(1)
    })

    test('found empty, looked at and left, it goes', async () => {
        const { server, page } = await uncommitted('')
        page.unmount()
        await pass(1000)
        expect(server.draft).toBeNull()
    })

    test('left with something in it, it stays', async () => {
        const { server, page, onLeftEmpty } = await uncommitted()
        await page.type('')
        await page.type('second', 0)
        page.unmount()
        await pass(1000)
        expect(server.draft?.snapshot).toEqual(note('second'))
        expect(server.count('discard')).toBe(0)
        expect(onLeftEmpty).not.toHaveBeenCalled()
    })

    test('written in somewhere else meanwhile, it stays', async () => {
        const { server, page, onLeftEmpty } = await uncommitted()
        await page.type('')
        server.savedElsewhere(note('theirs'))
        page.unmount()
        await pass(OUTAGE)
        expect(server.draft?.snapshot).toEqual(note('theirs'))
        expect(onLeftEmpty).not.toHaveBeenCalled()
    })

    describe('committed somewhere else meanwhile, where the next draft has reached the same revision: that stays', () => {
        test.each([['with something in it', 'theirs, more'], ['emptied too', '']])('%s', async (_what, text) => {
            const { server, page, onLeftEmpty } = await uncommitted()
            await page.type('')
            const { rev } = server.draft!
            server.savedElsewhere(note('theirs'))
            server.committedElsewhere()
            server.savedElsewhere(note('theirs, more'))
            server.savedElsewhere(note(text))
            expect(server.draft?.rev).toBe(rev)
            page.unmount()
            await pass(OUTAGE)
            expect(server.draft?.snapshot).toEqual(note(text))
            expect(onLeftEmpty).not.toHaveBeenCalled()
        })
    })

    test('saved empty somewhere else since: that window has it open, and it stays', async () => {
        const { server, page, onLeftEmpty } = await uncommitted('')
        server.savedElsewhere(NOTHING)
        page.unmount()
        await pass(OUTAGE)
        expect(server.draft?.rev).toBe(2)
        expect(onLeftEmpty).not.toHaveBeenCalled()
    })

    test('something else is in it at the revision that was empty here: it stays', async () => {
        const { server, page, onLeftEmpty } = await uncommitted('')
        server.discardedElsewhere()
        server.make(note('theirs'))
        page.unmount()
        await pass(OUTAGE)
        expect(server.draft?.snapshot).toEqual(note('theirs'))
        expect(onLeftEmpty).not.toHaveBeenCalled()
    })

    test('its draft could not be read, so the sheet is blank: left, it stays', async () => {
        const server = draftServer({ version: 0, snapshot: NOTHING, draft: { rev: 1, baseVersion: 0, snapshot: note('first') } })
        server.lose('read', 'call', 'call', 'call', 'call', 'call', 'call')
        const page = await open({ published: NOTHING, publishedVersion: 0 })
        await pass(OUTAGE)
        expect(page.result.current.snapshot).toEqual(NOTHING)
        page.unmount()
        await pass(1000)
        expect(server.draft?.snapshot).toEqual(note('first'))
        expect(server.count('discard')).toBe(0)
    })

    test('a committed item with a draft like the published text, opened and left: the draft stays', async () => {
        const server = published4(3, 'published')
        const page = await open()
        page.unmount()
        await pass(1000)
        expect(server.count('discard')).toBe(0)
        expect(server.draft).not.toBeNull()
    })

    test('a committed item whose draft is back to the published text only loses the draft, as before', async () => {
        const server = published4(3)
        const page = await open()
        await page.type('published')
        expect(server.draft).toBeNull()
        expect(server.count('save')).toBe(0)
        page.unmount()
        await pass(1000)
        expect(server.count('discard')).toBe(1)
        expect(server.published()).toEqual(PUBLISHED)
    })
})

describe('a new item, before it is made', () => {
    const fresh = async (options: Partial<Parameters<typeof open>[0]> = {}) => {
        const server = draftServer({ version: 0, snapshot: NOTHING })
        const create = jest.fn(async (first: Note) => {
            server.make(first)
            return 'INS-1'
        })
        return { server, create, page: await open({ id: null, published: NOTHING, publishedVersion: 0, create, ...options }) }
    }

    test('typed and emptied at once: nothing is made', async () => {
        const { server, create, page } = await fresh()
        await page.type('a', 500)
        await page.type('', 2000)
        expect(create).not.toHaveBeenCalled()
        expect(page.result.current.status).toBeNull()
        await page.type('b')
        expect(server.draft?.snapshot).toEqual(note('b'))
    })

    test('made, emptied, typed in again: one item, with the newest text', async () => {
        const { server, create, page } = await fresh()
        await page.type('first')
        await page.type('')
        await page.type('second')
        expect(create).toHaveBeenCalledTimes(1)
        expect(server.draft?.snapshot).toEqual(note('second'))
    })

    test('its first save was lost and nothing was made; emptied, Try again makes no empty one', async () => {
        const create = jest.fn(async (_first: Note) => { throw new ServerMessageError(LOST, 502, 'ANSWER_LOST') })
        const { page } = await fresh({ create, findCreated: async () => null })
        await page.type('first', OUTAGE)
        expect(page.result.current.status).toBe('failed')
        await page.type('', OUTAGE)
        await act(async () => { page.result.current.tryAgain?.() })
        await pass(0)
        expect(create).toHaveBeenCalledTimes(1)
        expect(page.result.current.status).toBeNull()
        expect(page.result.current.error).toBeNull()
    })

    test('its first save was lost, and it was emptied before the look: typed in again, it is not made again by itself', async () => {
        const create = jest.fn(async (_first: Note) => { throw new ServerMessageError(LOST, 502, 'ANSWER_LOST') })
        const { page } = await fresh({ create, findCreated: async () => null })
        await page.type('first')
        await page.type('', OUTAGE)
        await page.type('second', OUTAGE)
        expect(create).toHaveBeenCalledTimes(1)
        expect(page.result.current.tryAgain).not.toBeNull()
    })
})
