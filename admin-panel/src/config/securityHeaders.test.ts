import { describe, expect, it } from 'vitest'
import { contentSecurityPolicy, securityHeaders } from './securityHeaders'
import { DEFAULT_BACKEND_URL } from './backend'
import { securityHeadersPlugin } from '../../vite.config'

const PRODUCTION = {
    VITE_BACKEND_URL: 'https://api.genflowly.com',
    VITE_AUTH0_DOMAIN: 'auth.genflowly.com',
}

const directives = (policy: string): Record<string, string[]> =>
    Object.fromEntries(policy.split('; ').map(part => {
        const [name, ...values] = part.split(' ')
        return [name, values]
    }))

const headers = (file: string): Record<string, string> =>
    Object.fromEntries(file.split('\n').filter(line => line.startsWith('  ')).map(line => {
        const [name, ...value] = line.trim().split(': ')
        return [name, value.join(': ')]
    }))

describe("the admin panel's security headers", () => {
    it('apply to every path: own scripts only, never framed, never indexed', () => {
        const file = securityHeaders(PRODUCTION)
        expect(file.split('\n')[0]).toBe('/*')
        const page = headers(file)
        const policy = directives(page['Content-Security-Policy'])
        expect(policy['script-src']).toEqual(["'self'", "'wasm-unsafe-eval'"])
        expect(policy['frame-ancestors']).toEqual(["'none'"])
        expect(policy['object-src']).toEqual(["'none'"])
        expect(page['X-Frame-Options']).toBe('DENY')
        expect(page['Strict-Transport-Security']).toBe('max-age=63072000; includeSubDomains')
        expect(page['X-Robots-Tag']).toBe('noindex, nofollow')
    })

    it('connect only to the API and Auth0 the build names', () => {
        const policy = directives(contentSecurityPolicy(PRODUCTION))
        expect(policy['connect-src']).toEqual(["'self'", 'https://api.genflowly.com', 'https://auth.genflowly.com'])
        expect(policy['frame-src']).toEqual(['https://auth.genflowly.com'])
    })

    it('name the API the panel falls back to when the build names none', () => {
        const policy = directives(contentSecurityPolicy({ VITE_AUTH0_DOMAIN: 'auth.genflowly.com' }))
        expect(policy['connect-src']).toContain(DEFAULT_BACKEND_URL)
    })

    it('stop the build on a setting that is no URL, without echoing it', () => {
        expect(() => contentSecurityPolicy({ ...PRODUCTION, VITE_BACKEND_URL: "https://x.test; script-src 'unsafe-inline'" }))
            .toThrow(/^VITE_BACKEND_URL is not an http\(s\) URL$/)
        expect(() => contentSecurityPolicy({ ...PRODUCTION, VITE_AUTH0_DOMAIN: 'auth.test/x' })).toThrow('VITE_AUTH0_DOMAIN is not a host name')
    })

    it('are emitted into the build as _headers from the settings Vite resolved', () => {
        const plugin = securityHeadersPlugin()
        const emitted: { fileName: string; source: string }[] = []
        ;(plugin.configResolved as (config: unknown) => void)({ env: PRODUCTION })
        ;(plugin.generateBundle as (this: unknown) => void).call({ emitFile: (file: { fileName: string; source: string }) => emitted.push(file) })
        expect(emitted).toEqual([{ type: 'asset', fileName: '_headers', source: securityHeaders(PRODUCTION) }])
        expect(plugin.apply).toBe('build')
    })
})
