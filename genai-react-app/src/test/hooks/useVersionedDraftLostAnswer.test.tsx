import { act, renderHook } from '@testing-library/react'
import { useVersionedDraft } from '../../hooks/useVersionedDraft'
import { useAuth } from '../../context/AuthContext'
import { clearHostRefusal, getHostRefusal } from '../../stores/hostRefusalStore'
import { setConnectivity } from '../../stores/connectivityStore'
import { draftServer } from './draftServer'

jest.mock('../../context/AuthContext', () => ({ useAuth: jest.fn() }))

interface Note { [key: string]: unknown; name: string; text: string }

const note = (text: string): Note => ({ name: 'VC', text })
const same = (a: Note, b: Note) => a.name === b.name && a.text === b.text
const PUBLISHED = note('published')
const ELSEWHERE = 'Your draft was saved somewhere else since you opened it. Reload to see it.'
const LOST = 'Something went wrong. This may have been done, so check before you try again.'

/** Lets [ms] go by, in steps, with what is waiting for an answer in between. */
const pass = (ms: number) => act(async () => {
    for (let gone = 0; gone <= ms; gone += 250) {
        for (let i = 0; i < 20; i++) await Promise.resolve()
        jest.advanceTimersByTime(250)
    }
    for (let i = 0; i < 20; i++) await Promise.resolve()
})
/** Longer than a call with all its repeats takes. */
const OUTAGE = 12_000

const open = async (options: { published?: Note; publishedVersion?: number; restoreFrom?: number; onStale?: () => void } = {}) => {
    const rendered = renderHook(props => useVersionedDraft<Note>(props), {
        initialProps: { type: 'instructions' as const, id: 'INS-1', published: PUBLISHED, publishedVersion: 4, same, ...options },
    })
    await pass(0)
    const { result } = rendered
    return {
        ...rendered,
        type: async (text: string, ms = 1000) => {
            act(() => result.current.update(note(text)))
            await pass(ms)
        },
        /** Starts [call], lets [ms] go by and gives its result. */
        press: async <T,>(call: () => Promise<T>, ms = OUTAGE): Promise<T | undefined> => {
            let ended: T | undefined
            act(() => { void call().then(value => { ended = value }) })
            await pass(ms)
            return ended
        },
    }
}

beforeEach(() => {
    jest.useFakeTimers()
    clearHostRefusal()
    setConnectivity({ internet: true, cloud: true })
    jest.spyOn(console, 'warn').mockImplementation(() => { })
    ;(useAuth as jest.Mock).mockReturnValue({ getAccessTokenSilently: async () => 'tok' })
})
afterEach(() => {
    jest.useRealTimers()
    jest.restoreAllMocks()
})

const published4 = (rev?: number, text = 'kept') => draftServer({
    version: 4, snapshot: PUBLISHED, ...(rev ? { draft: { rev, baseVersion: 4, snapshot: note(text) } } : {}),
})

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
        expect(await page.press(() => page.result.current.discard())).toBe(true)
        expect(page.result.current.snapshot).toEqual(PUBLISHED)
        expect(getHostRefusal()).toBeNull()

        await page.type('one')
        server.lose('discard', 'answer')
        server.lose('read', 'call', 'call')
        expect(await page.press(() => page.result.current.discard())).toBe(false)
        expect(server.draft).toBeNull()
        expect(getHostRefusal()?.code).toBe('ANSWER_LOST')
        expect(page.result.current.snapshot).toEqual(note('one'))
        expect(await page.press(() => page.result.current.discard())).toBe(true)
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
