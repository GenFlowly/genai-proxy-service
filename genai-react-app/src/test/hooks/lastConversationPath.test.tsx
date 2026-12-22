import { act, renderHook } from '@testing-library/react'
import {
    forgetAllConversationPaths,
    forgetConversation,
    forgetConversationPath,
    lastConversationPath,
    lastConversationPathKey,
    rememberConversationPath,
    useLastConversationPaths,
} from '../../hooks/lastConversationPath'

describe('lastConversationPath', () => {
    beforeEach(() => sessionStorage.clear())

    test('keeps each space its own conversation, per tab, under the keys the Mac app reads', () => {
        rememberConversationPath('chat', 'c-1')
        rememberConversationPath('build', 'b-1')

        expect(sessionStorage.getItem('unbiase:lastConversationPath:chat')).toBe('/chat/c-1')
        expect(sessionStorage.getItem('unbiase:lastConversationPath:build')).toBe('/build/b-1')
        expect(lastConversationPath('chat')).toBe('/chat/c-1')
        expect(lastConversationPath('build')).toBe('/build/b-1')
        expect(Object.keys(localStorage).filter(key => key.includes('lastConversationPath'))).toEqual([])
    })

    test('the id is encoded as in the route', () => {
        rememberConversationPath('chat', 'a/b?c')
        expect(lastConversationPath('chat')).toBe('/chat/a%2Fb%3Fc')
    })

    test('nothing remembered is null', () => {
        expect(lastConversationPath('chat')).toBeNull()
        expect(lastConversationPath('build')).toBeNull()
    })

    test.each([
        ['chat', '/build/b-1'],
        ['chat', '/chat'],
        ['chat', '/chat/c-1/edit'],
        ['chat', '/chat/c-1?x=1'],
        ['chat', 'https://example.com/chat/c-1'],
        ['build', '/chat/c-1'],
        ['build', '//example.com/build/b-1'],
    ] as const)('a %s value of %s is not followed', (space, value) => {
        sessionStorage.setItem(lastConversationPathKey(space), value)
        expect(lastConversationPath(space)).toBeNull()
    })

    test('forgetting a space leaves the other', () => {
        rememberConversationPath('chat', 'c-1')
        rememberConversationPath('build', 'b-1')

        forgetConversationPath('chat')

        expect(lastConversationPath('chat')).toBeNull()
        expect(lastConversationPath('build')).toBe('/build/b-1')
    })

    test('a deleted conversation is forgotten in the space it was remembered in, and only it', () => {
        rememberConversationPath('chat', 'c-1')
        rememberConversationPath('build', 'b-1')

        forgetConversation('b-1')
        expect(lastConversationPath('build')).toBeNull()
        expect(lastConversationPath('chat')).toBe('/chat/c-1')

        forgetConversation('other')
        expect(lastConversationPath('chat')).toBe('/chat/c-1')
    })

    test('signing out forgets both', () => {
        rememberConversationPath('chat', 'c-1')
        rememberConversationPath('build', 'b-1')

        forgetAllConversationPaths()

        expect(sessionStorage.length).toBe(0)
    })

    test('the hook follows every change, and only a change re-renders', () => {
        let renders = 0
        const { result } = renderHook(() => {
            renders += 1
            return useLastConversationPaths()
        })
        expect(result.current).toEqual({ chat: null, build: null })

        act(() => rememberConversationPath('build', 'b-1'))
        expect(result.current).toEqual({ chat: null, build: '/build/b-1' })
        const after = renders

        act(() => rememberConversationPath('build', 'b-1'))
        expect(renders).toBe(after)

        act(() => forgetConversationPath('build'))
        expect(result.current).toEqual({ chat: null, build: null })
    })

    test('with storage off, nothing is remembered and nothing throws', () => {
        const getItem = jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied') })
        const setItem = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied') })
        try {
            expect(() => rememberConversationPath('chat', 'c-1')).not.toThrow()
            expect(lastConversationPath('chat')).toBeNull()
        } finally {
            getItem.mockRestore()
            setItem.mockRestore()
        }
    })
})
