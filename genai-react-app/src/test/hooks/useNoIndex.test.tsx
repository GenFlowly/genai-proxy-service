import fs from 'fs'
import path from 'path'
import React from 'react'
import { render } from '@testing-library/react'
import { useNoIndex } from '../../hooks/useNoIndex'

const robotsMeta = () => [...document.head.querySelectorAll('meta[name="robots"]')].map(m => m.getAttribute('content'))

function NotIndexed() {
    useNoIndex()
    return null
}

describe('a conversation page and search engines', () => {
    test('the page asks not to be indexed while it is shown, and stops asking when it goes', () => {
        const { unmount } = render(<NotIndexed />)
        expect(robotsMeta()).toEqual(['noindex, nofollow'])
        unmount()
        expect(robotsMeta()).toEqual([])
    })

    test('robots.txt keeps crawlers off conversation pages and leaves the rest of the site open', () => {
        const robots = fs.readFileSync(path.join(__dirname, '..', '..', '..', 'public', 'robots.txt'), 'utf8')
        const rules = robots.split('\n').filter(line => line && !line.startsWith('#'))
        expect(rules).toEqual(['User-agent: *', 'Disallow: /chat/', 'Disallow: /build/'])
    })
})
