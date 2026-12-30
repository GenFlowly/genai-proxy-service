import path from 'path'
import { endpoints } from './endpoints'

const ROUTES = path.resolve(__dirname, '../../../desktop-app/src/facade/routes')

interface MacRoutes {
    buildRoutes(): readonly { pattern: string }[]
    matchPath(pattern: string, path: string): Record<string, string> | null
}

/** Each path of `endpoints` below /api, a parameter standing for whatever it is given. */
function paths(): string[] {
    const urls = Object.values(endpoints).map(endpoint => typeof endpoint === 'function'
        ? (endpoint as (...args: unknown[]) => string)(...Array(8).fill('p'))
        : endpoint)
    return urls.filter((url): url is string => typeof url === 'string' && url.includes('/api/v1/'))
        .map(url => url.slice(url.indexOf('/api/v1/') + '/api'.length).split('?')[0])
}

/**
 * The Mac app answers this app's calls itself or sends them on, by a table of its own. Its suite holds the same
 * rule, but it runs only for a change under desktop-app, and a new path is added here.
 */
test('the Mac app has a line for every path this app calls: add a new one to desktop-app/src/facade/routes.ts', () => {
    const { buildRoutes, matchPath } = jest.requireActual<MacRoutes>(ROUTES)
    const patterns = buildRoutes().map(route => route.pattern).filter(pattern => pattern !== '/v1/*')
    expect(paths().length).toBeGreaterThan(80)
    expect(paths().filter(called => !patterns.some(pattern => matchPath(pattern, called)))).toEqual([])
})
