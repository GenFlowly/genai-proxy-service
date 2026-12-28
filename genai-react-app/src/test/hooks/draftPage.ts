import { act, renderHook } from '@testing-library/react'
import { useVersionedDraft } from '../../hooks/useVersionedDraft'
import { useAuth } from '../../context/AuthContext'
import { clearHostRefusal } from '../../stores/hostRefusalStore'
import { setConnectivity } from '../../stores/connectivityStore'
import { draftServer } from './draftServer'

/** What the tests of a page on [draftServer] share. The test file itself mocks `AuthContext`, with `useAuth` a `jest.fn()`. */
export interface Note { [key: string]: unknown; name: string; text: string }

export const note = (text: string): Note => ({ name: 'VC', text })
export const same = (a: Note, b: Note) => a.name === b.name && a.text === b.text
export const PUBLISHED = note('published')
export const ELSEWHERE = 'Your draft was saved somewhere else since you opened it. Reload to see it.'
export const LOST = 'Something went wrong. This may have been done, so check before you try again.'

/** Lets [ms] go by, in steps, with what is waiting for an answer in between. */
export const pass = (ms: number) => act(async () => {
    for (let gone = 0; gone <= ms; gone += 250) {
        for (let i = 0; i < 20; i++) await Promise.resolve()
        jest.advanceTimersByTime(250)
    }
    for (let i = 0; i < 20; i++) await Promise.resolve()
})
/** Longer than a call with all its repeats takes. */
export const OUTAGE = 12_000

export const open = async (options: Partial<Parameters<typeof useVersionedDraft<Note>>[0]> = {}) => {
    const rendered = renderHook(props => useVersionedDraft<Note>(props), {
        initialProps: { type: 'instructions' as const, id: 'INS-1' as string | null, published: PUBLISHED, publishedVersion: 4, same, ...options },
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

export const published4 = (rev?: number, text = 'kept') => draftServer({
    version: 4, snapshot: PUBLISHED, ...(rev ? { draft: { rev, baseVersion: 4, snapshot: note(text) } } : {}),
})

export const startDraftTest = () => {
    jest.useFakeTimers()
    clearHostRefusal()
    setConnectivity({ internet: true, cloud: true })
    jest.spyOn(console, 'warn').mockImplementation(() => { })
    ;(useAuth as jest.Mock).mockReturnValue({ getAccessTokenSilently: async () => 'tok' })
}

export const endDraftTest = () => {
    jest.useRealTimers()
    jest.restoreAllMocks()
}
