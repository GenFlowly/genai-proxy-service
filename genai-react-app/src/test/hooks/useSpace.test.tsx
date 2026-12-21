import React from 'react'
import { renderHook } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { spaceOf, spacePath, useSpace } from '../../hooks/useSpace'

const wrapperAt = (path: string) => ({ children }: { children: React.ReactNode }) => (
    <MemoryRouter initialEntries={[path]}>{children}</MemoryRouter>
)

describe('useSpace', () => {
    test.each([
        ['/build', 'build'],
        ['/build/abc', 'build'],
        ['/chat', 'chat'],
        ['/chat/abc', 'chat'],
        ['/', 'chat'],
        ['/memory', 'chat'],
    ])('%s is %s', (path, space) => {
        const { result } = renderHook(() => useSpace(), { wrapper: wrapperAt(path) })
        expect(result.current).toBe(space)
    })

    test('a path that only starts with the word is not Build', () => {
        expect(spaceOf('/buildings')).toBe('chat')
    })
})

describe('spacePath', () => {
    test('the page itself', () => {
        expect(spacePath('chat')).toBe('/chat')
        expect(spacePath('build')).toBe('/build')
        expect(spacePath('build', null)).toBe('/build')
    })

    test('one of its conversations', () => {
        expect(spacePath('chat', 'abc')).toBe('/chat/abc')
        expect(spacePath('build', 'abc')).toBe('/build/abc')
    })

    test('an id is one path segment', () => {
        expect(spacePath('chat', 'a/b c')).toBe('/chat/a%2Fb%20c')
    })
})
