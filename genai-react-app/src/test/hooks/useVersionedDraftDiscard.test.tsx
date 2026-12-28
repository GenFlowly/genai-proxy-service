import { act } from '@testing-library/react'
import { ELSEWHERE, OUTAGE, PUBLISHED, endDraftTest, note, open, pass, published4, startDraftTest } from './draftPage'
import { draftServer } from './draftServer'

jest.mock('../../context/AuthContext', () => ({ useAuth: jest.fn() }))

beforeEach(startDraftTest)
afterEach(endDraftTest)

describe('Discard after a save that failed (UA-861)', () => {
    test('the draft goes, and with it what could not be saved', async () => {
        const server = published4(3)
        const page = await open()
        server.down(true)
        await page.type('one', OUTAGE)
        expect(page.result.current.status).toBe('failed')
        expect(page.result.current.canDiscard).toBe(true)

        server.down(false)
        expect(await page.press(() => page.result.current.discard())).toBe('discarded')
        expect(server.draft).toBeNull()
        expect(server.count('discard')).toBe(1)
        expect(page.result.current.snapshot).toEqual(PUBLISHED)
        expect(page.result.current.error).toBeNull()
        expect(page.result.current.status).toBeNull()
        expect(page.result.current.canDiscard).toBe(false)

        await page.type('again')
        expect(server.draft).toMatchObject({ rev: 1, baseVersion: 4, snapshot: note('again') })
    })

    test('the save had arrived after all: its draft goes', async () => {
        const server = published4(3)
        const page = await open()
        server.lose('save', 'answer')
        act(() => page.result.current.update(note('one')))
        await pass(1000)
        server.down(true)
        await pass(OUTAGE)
        expect(server.draft).toMatchObject({ rev: 4 })
        server.down(false)
        expect(await page.press(() => page.result.current.discard())).toBe('discarded')
        expect(server.draft).toBeNull()
        expect(page.result.current.snapshot).toEqual(PUBLISHED)
    })

    test('a first draft that was never saved: nothing to remove, and the published text is back', async () => {
        const server = published4()
        const page = await open()
        server.down(true)
        await page.type('one', OUTAGE)
        expect(page.result.current.hasDraft).toBe(false)
        expect(page.result.current.canDiscard).toBe(true)
        server.down(false)
        expect(await page.press(() => page.result.current.discard())).toBe('discarded')
        expect(server.count('discard')).toBe(0)
        expect(page.result.current.snapshot).toEqual(PUBLISHED)
        expect(page.result.current.error).toBeNull()
    })

    test('nothing gets through: it says so, and what was typed stays and is saved later', async () => {
        const server = published4(3)
        const page = await open()
        await page.type('one', 0)
        server.down(true)
        expect(await page.press(() => page.result.current.discard(), 2 * OUTAGE)).toBeNull()
        expect(page.result.current.snapshot).toEqual(note('one'))
        expect(page.result.current.error).not.toBeNull()
        server.down(false)
        await page.type('one two')
        expect(server.draft?.snapshot).toEqual(note('one two'))
    })

    test('it fails while an edit waits to be saved: that edit is saved all the same', async () => {
        const server = published4(3)
        const page = await open()
        server.lose('discard', 'call')
        server.lose('read', 'call', 'call')
        await page.type('one', 0)
        expect(await page.press(() => page.result.current.discard())).toBeNull()
        await pass(OUTAGE)
        expect(server.draft).toMatchObject({ snapshot: note('one') })
    })
})

test('Discard right after typing: what waits to be saved goes with the draft, and is not saved first', async () => {
    const server = published4(3)
    const page = await open()
    await page.type('one', 0)
    expect(await page.press(() => page.result.current.discard())).toBe('discarded')
    expect(server.draft).toBeNull()
    expect(server.count('save')).toBe(0)
})

describe('Discard after a conflict (UA-861)', () => {
    test('what was typed here goes; the draft saved somewhere else opens and stays, and Discard again removes that', async () => {
        const server = published4(3)
        const page = await open()
        server.savedElsewhere(note('theirs'))
        await page.type('mine')
        expect(page.result.current.error).toBe(ELSEWHERE)

        expect(await page.press(() => page.result.current.discard())).toBe('savedElsewhere')
        expect(server.draft).toMatchObject({ rev: 4, snapshot: note('theirs') })
        expect(page.result.current.snapshot).toEqual(note('theirs'))
        expect(page.result.current.error).toBeNull()
        expect(page.result.current.hasDraft).toBe(true)

        await page.type('theirs and mine')
        expect(server.draft).toMatchObject({ rev: 5, snapshot: note('theirs and mine') })
        expect(await page.press(() => page.result.current.discard())).toBe('discarded')
        expect(server.draft).toBeNull()
    })

    test('the first draft was made somewhere else: it opens, and isn\'t removed unseen', async () => {
        const server = published4()
        const page = await open()
        server.savedElsewhere(note('theirs'))
        await page.type('mine')
        expect(page.result.current.canDiscard).toBe(true)
        expect(await page.press(() => page.result.current.discard())).toBe('savedElsewhere')
        expect(server.draft?.snapshot).toEqual(note('theirs'))
        expect(page.result.current.snapshot).toEqual(note('theirs'))
    })

    test('the draft was committed somewhere else: the page is told, and what is typed before it knows the version is an edit of the old one', async () => {
        const server = published4(3)
        const onStale = jest.fn()
        const page = await open({ onStale })
        server.committedElsewhere()
        await page.type('mine')
        expect(await page.press(() => page.result.current.discard())).toBe('discarded')
        expect(server.version).toBe(5)
        expect(onStale).toHaveBeenCalledTimes(1)
        expect(page.result.current.snapshot).toEqual(PUBLISHED)

        await page.type('published and more')
        expect(server.draft).toMatchObject({ baseVersion: 4 })
        expect(await page.press(() => page.result.current.commit(''))).toBeNull()
        expect(server.version).toBe(5)
    })

    test('an item without a version was discarded somewhere else: it is gone, which is what was asked for', async () => {
        const nothing = note('')
        const server = draftServer({ version: 0, snapshot: nothing, draft: { rev: 1, baseVersion: 0, snapshot: note('first') } })
        const page = await open({ published: nothing, publishedVersion: 0 })
        server.discardedElsewhere()
        await page.type('second')
        expect(page.result.current.status).toBe('failed')
        expect(await page.press(() => page.result.current.discard())).toBe('discarded')
    })

    test('the item itself was deleted somewhere else: Discard says so', async () => {
        const server = published4(3)
        const page = await open()
        server.deletedElsewhere()
        await page.type('one')
        expect(await page.press(() => page.result.current.discard())).toBeNull()
        expect(page.result.current.error).toBe("That item doesn't exist, or you can't see it.")
        expect(page.result.current.snapshot).toEqual(note('one'))
    })
})
