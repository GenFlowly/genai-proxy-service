import { act } from '@testing-library/react'
import { getHostRefusal } from '../../stores/hostRefusalStore'
import { ELSEWHERE, LOST, OUTAGE, PUBLISHED, endDraftTest, note, open, pass, published4, same, startDraftTest } from './draftPage'
import { draftServer } from './draftServer'

jest.mock('../../context/AuthContext', () => ({ useAuth: jest.fn() }))

beforeEach(startDraftTest)
afterEach(endDraftTest)

describe('a save whose answer never came (UA-851)', () => {
    test('its repeat is refused for the revision: the draft holds what was sent, so it counts as saved and typing goes on', async () => {
        const server = published4(3)
        server.lose('save', 'answer')
        const page = await open()

        await page.type('one', 3000)
        expect(server.count('save')).toBe(2)
        expect(page.result.current.status).toBe('saved')
        expect(page.result.current.error).toBeNull()

        await page.type('one two')
        expect(server.draft).toMatchObject({ rev: 5, snapshot: note('one two') })
        expect(page.result.current.error).toBeNull()
    })

    test('nothing gets through for a while: all that was typed since is saved once the server answers again', async () => {
        const server = published4(3)
        const page = await open()
        server.lose('save', 'answer')
        act(() => page.result.current.update(note('one')))
        await pass(1000)
        server.down(true)
        await pass(OUTAGE)
        expect(server.draft).toMatchObject({ rev: 4, snapshot: note('one') })
        expect(page.result.current.status).toBe('failed')
        await page.type('one two', OUTAGE)
        expect(page.result.current.status).toBe('failed')

        server.down(false)
        await page.type('one two three')

        expect(server.draft).toMatchObject({ rev: 5, snapshot: note('one two three') })
        expect(page.result.current.snapshot).toEqual(note('one two three'))
        expect(page.result.current.status).toBe('saved')
        expect(page.result.current.error).toBeNull()
    })

    test('a first draft, saved without an answer, is taken over too', async () => {
        const server = published4()
        server.lose('save', 'answer')
        const page = await open()
        await page.type('one', 3000)
        await page.type('one two')
        expect(server.draft).toMatchObject({ rev: 2, snapshot: note('one two') })
    })

    describe('a first draft, saved without an answer, and then the published text again', () => {
        const lostFirst = async () => {
            const server = published4()
            const page = await open()
            server.lose('save', 'answer')
            act(() => page.result.current.update(note('one')))
            await pass(1000)
            server.down(true)
            await pass(OUTAGE)
            expect(server.draft).toMatchObject({ rev: 1, snapshot: note('one') })
            expect(page.result.current.status).toBe('failed')
            return { server, page }
        }
        const nothingToCommit = async ({ server, page }: Awaited<ReturnType<typeof lostFirst>>) => {
            expect(await page.press(() => page.result.current.commit(''))).toBeNull()
            expect(page.result.current.error).toBe('Nothing to commit: your draft is the same as v4.')
            expect(page.result.current.status).toBeNull()
            expect(server.draft).toBeNull()
            expect(server.version).toBe(4)
        }

        test('that draft goes too, and a commit has nothing old to say', async () => {
            const { server, page } = await lostFirst()
            server.down(false)
            await page.type('published')
            expect(server.draft).toBeNull()
            expect(page.result.current.status).toBeNull()
            await nothingToCommit({ server, page })
        })

        test("it can't be looked for yet: the page says that it isn't saved, and Commit looks again", async () => {
            const { server, page } = await lostFirst()
            await page.type('published', OUTAGE)
            expect(page.result.current.status).toBe('failed')
            server.down(false)
            await nothingToCommit({ server, page })
        })

        test('something was typed while it was looked for: that is saved over it', async () => {
            const { server, page } = await lostFirst()
            await page.type('published', 2000)
            server.down(false)
            await page.type('two', OUTAGE)
            expect(server.draft).toMatchObject({ snapshot: note('two') })
            expect(page.result.current.status).toBe('saved')
        })

        test('it never got there: nothing to remove', async () => {
            const server = published4()
            const page = await open()
            server.down(true)
            await page.type('one', OUTAGE)
            server.down(false)
            await page.type('published')
            expect(server.count('discard')).toBe(0)
            await nothingToCommit({ server, page })
        })

        test('another window has saved its own since: that stays', async () => {
            const { server, page } = await lostFirst()
            server.savedElsewhere(note('theirs'))
            server.down(false)
            await page.type('published')
            expect(server.draft?.snapshot).toEqual(note('theirs'))
            expect(server.count('discard')).toBe(0)
            expect(page.result.current.status).toBeNull()
        })
    })

    test('typed while the save was failing: saved after it, not dropped', async () => {
        const server = published4(3)
        const page = await open()
        server.down(true)
        await page.type('one', 1500)
        act(() => page.result.current.update(note('one two')))
        await pass(2000)
        await pass(4000)
        server.down(false)
        await pass(OUTAGE)
        expect(server.draft?.snapshot).toEqual(note('one two'))
        expect(page.result.current.status).toBe('saved')
    })

    test('back to the text saved before it: that is sent, as the server may hold the other', async () => {
        const server = published4(3)
        const page = await open()
        await page.type('one')
        server.lose('save', 'answer')
        act(() => page.result.current.update(note('one two')))
        await pass(1000)
        server.down(true)
        await pass(OUTAGE)
        expect(server.draft?.snapshot).toEqual(note('one two'))

        server.down(false)
        await page.type('one')
        expect(server.draft).toMatchObject({ rev: 6, snapshot: note('one') })
    })
})

describe('a draft somebody else changed', () => {
    test('stays as it is, and the page says so and keeps what was typed', async () => {
        const server = published4(3)
        const page = await open()
        server.savedElsewhere(note('theirs'))

        await page.type('mine')
        expect(page.result.current.status).toBe('failed')
        expect(page.result.current.error).toBe(ELSEWHERE)
        await page.type('mine still')

        expect(server.draft).toMatchObject({ rev: 4, snapshot: note('theirs') })
        expect(page.result.current.error).toBe(ELSEWHERE)
        expect(page.result.current.snapshot).toEqual(note('mine still'))
    })

    test('also after a save of this page that lost its answer', async () => {
        const server = published4(3)
        const page = await open()
        server.lose('save', 'answer')
        act(() => page.result.current.update(note('mine')))
        await pass(1000)
        server.down(true)
        await pass(OUTAGE)
        server.savedElsewhere(note('theirs'))
        server.down(false)

        await page.type('mine still')
        await page.type('mine again')
        expect(server.draft).toMatchObject({ rev: 5, snapshot: note('theirs') })
        expect(page.result.current.error).toBe(ELSEWHERE)
    })

    test('a draft removed somewhere else is not made again', async () => {
        const server = published4(3)
        const page = await open()
        server.committedElsewhere()
        await page.type('mine')
        expect(server.draft).toBeNull()
        expect(page.result.current.error).toBe(ELSEWHERE)
    })
})

describe('a removal whose answer never came', () => {
    test('back to the published text: read, the draft is gone, and typing makes a new one', async () => {
        const server = published4(3)
        server.lose('discard', 'answer')
        const page = await open()
        await page.type('published', 3000)
        expect(server.draft).toBeNull()
        expect(page.result.current.error).toBeNull()
        expect(page.result.current.hasDraft).toBe(false)
        expect(getHostRefusal()).toBeNull()

        await page.type('again')
        expect(server.draft).toMatchObject({ rev: 1, baseVersion: 4, snapshot: note('again') })
    })

    test('and nothing could be read either: the next edit finds the draft gone and is saved', async () => {
        const server = published4(3)
        const page = await open()
        server.lose('discard', 'answer')
        server.lose('read', 'call', 'call')
        await page.type('published', OUTAGE)
        expect(server.draft).toBeNull()
        expect(page.result.current.error).toBe(LOST)

        await page.type('again')
        expect(server.draft).toMatchObject({ rev: 1, baseVersion: 4, snapshot: note('again') })
        expect(page.result.current.error).toBeNull()
    })

    test('Discard: read, the draft is gone; pressed again after an outage it is done too', async () => {
        const server = published4(3)
        server.lose('discard', 'answer')
        const page = await open()
        expect(await page.press(() => page.result.current.discard())).toBe('discarded')
        expect(page.result.current.snapshot).toEqual(PUBLISHED)
        expect(getHostRefusal()).toBeNull()

        await page.type('one')
        server.lose('discard', 'answer')
        server.lose('read', 'call', 'call')
        expect(await page.press(() => page.result.current.discard())).toBeNull()
        expect(server.draft).toBeNull()
        expect(getHostRefusal()?.code).toBe('ANSWER_LOST')
        expect(page.result.current.snapshot).toEqual(note('one'))
        expect(await page.press(() => page.result.current.discard())).toBe('discarded')
        expect(page.result.current.snapshot).toEqual(PUBLISHED)
    })
})

describe('a commit whose answer never came', () => {
    test('read, the draft is gone: committed, and nobody is told otherwise', async () => {
        const server = published4(3)
        server.lose('commit', 'answer')
        const page = await open()
        expect(await page.press(() => page.result.current.commit('Why'))).toBe(5)
        expect(server.version).toBe(5)
        expect(page.result.current.error).toBeNull()
        expect(page.result.current.hasDraft).toBe(false)
        expect(getHostRefusal()).toBeNull()

        await page.type('after')
        expect(server.draft).toMatchObject({ baseVersion: 5, snapshot: note('after') })
    })

    const lostInAnOutage = async (onStale?: () => void) => {
        const server = published4(3)
        const page = await open({ onStale })
        server.lose('commit', 'answer')
        server.lose('read', 'call', 'call')
        expect(await page.press(() => page.result.current.commit(''))).toBeNull()
        expect(server.version).toBe(5)
        expect(page.result.current.error).toBe(LOST)
        expect(getHostRefusal()?.code).toBe('ANSWER_LOST')
        return { server, page }
    }

    test('and nothing could be read either: Commit again finds the version, and makes no second one', async () => {
        const { server, page } = await lostInAnOutage()
        expect(await page.press(() => page.result.current.commit(''))).toBe(5)
        expect(server.count('commit')).toBe(1)
        expect(page.result.current.error).toBeNull()
    })

    test('typed since: the text is a draft of the new version, and commits as the next', async () => {
        const onStale = jest.fn()
        const { server, page } = await lostInAnOutage(onStale)
        await page.type('and more')
        expect(server.draft).toMatchObject({ rev: 1, baseVersion: 5, snapshot: note('and more') })
        expect(onStale).toHaveBeenCalled()
        expect(page.result.current.status).toBe('saved')

        expect(await page.press(() => page.result.current.commit(''))).toBe(6)
        expect(server.published()).toEqual(note('and more'))
    })

    test('the page hears of the new version first: the draft is not called out of date', async () => {
        const { page } = await lostInAnOutage()
        page.rerender({ type: 'instructions', id: 'INS-1', published: note('kept'), publishedVersion: 5, same })
        await pass(0)
        expect(page.result.current.stale).toBe(false)
        expect(page.result.current.hasDraft).toBe(false)
        expect(page.result.current.changed).toBe(false)
    })

    test('back to the text of the version before: a change of the new one, not nothing', async () => {
        const { server, page } = await lostInAnOutage()
        await page.type('and more')
        await page.type('published')
        expect(server.draft).toMatchObject({ baseVersion: 5, snapshot: note('published') })
    })

    test('it never got there: read, the draft is still there, so the person hears of it and Commit makes one version', async () => {
        const server = published4(3)
        server.lose('commit', 'call')
        const page = await open()
        expect(await page.press(() => page.result.current.commit(''))).toBeNull()
        expect(getHostRefusal()?.code).toBe('ANSWER_LOST')
        expect(server.version).toBe(4)
        expect(await page.press(() => page.result.current.commit(''))).toBe(5)
        expect(server.count('commit')).toBe(2)
    })

    test('refused for a reason: the refusal counts, and a draft committed elsewhere later is not taken for ours', async () => {
        const server = published4(3)
        const page = await open()
        server.savedElsewhere(note('theirs'))
        expect(await page.press(() => page.result.current.commit(''))).toBeNull()
        expect(page.result.current.error).toBe(ELSEWHERE)
        server.committedElsewhere()
        await page.type('mine')
        expect(server.draft).toBeNull()
        expect(page.result.current.error).toBe(ELSEWHERE)
    })
})

describe('a restore whose answer never came', () => {
    test('read, the draft holds the version asked for: it opens', async () => {
        const server = draftServer({ version: 5, snapshot: note('newer'), older: { 4: PUBLISHED } })
        server.lose('restore', 'answer')
        const page = await open({ published: note('newer'), publishedVersion: 5, restoreFrom: 4 })
        await pass(3000)
        expect(server.draft).toMatchObject({ rev: 1, restoredFrom: 4 })
        expect(page.result.current.snapshot).toEqual(PUBLISHED)
        expect(page.result.current.hasDraft).toBe(true)
        expect(page.result.current.error).toBeNull()
    })

    test('the draft is the one from before: not restored, and the person hears it', async () => {
        const server = draftServer({ version: 5, snapshot: note('newer'), older: { 4: PUBLISHED } })
        server.lose('restore', 'call')
        const page = await open({ published: note('newer'), publishedVersion: 5, restoreFrom: 4 })
        await pass(3000)
        expect(server.draft).toBeNull()
        expect(page.result.current.error).toBe(LOST)
    })
})
