import fs from 'fs'
import path from 'path'

const { contentSecurityPolicy, securityHeaders } = require('../../../scripts/securityHeaders')

const APP_DIR = path.join(__dirname, '..', '..', '..')

// A production build's environment, with a made-up Sentry key and support API.
const PRODUCTION = {
    REACT_APP_BACKEND_URL: 'https://api.genflowly.com',
    REACT_APP_AUTH0_DOMAIN: 'auth.genflowly.com',
    REACT_APP_SENTRY_DSN: 'https://0123456789abcdef@o1.ingest.us.sentry.io/2',
    REACT_APP_SUPPORT_API_URL: 'https://abc123.execute-api.us-east-1.amazonaws.com/prod/support',
    ATTACHMENT_UPLOAD_ORIGINS: 'https://*.s3.amazonaws.com',
    ATTACHMENT_UPLOAD_REGION: 'us-east-1',
}

const directives = (policy: string): Record<string, string[]> =>
    Object.fromEntries(policy.split('; ').map(part => {
        const [name, ...values] = part.split(' ')
        return [name, values]
    }))

/** The headers a path gets from a `_headers` file: every rule whose path matches, as Cloudflare Pages merges them. */
function headersFor(file: string, pathname: string): Record<string, string> {
    const headers: Record<string, string> = {}
    let matches = false
    for (const line of file.split('\n')) {
        if (!line.trim()) continue
        if (!line.startsWith(' ')) {
            const pattern = new RegExp(`^${line.trim().replace(/[.]/g, '\\.').replace(/\*/g, '.*')}$`)
            matches = pattern.test(pathname)
        } else if (matches) {
            const [name, ...value] = line.trim().split(': ')
            headers[name] = value.join(': ')
        }
    }
    return headers
}

describe('the web app’s security headers', () => {
    test('every page gets a policy that runs only the build’s own scripts and is never framed', () => {
        const page = headersFor(securityHeaders(PRODUCTION), '/')
        const policy = directives(page['Content-Security-Policy'])
        expect(policy['default-src']).toEqual(["'self'"])
        expect(policy['script-src']).toEqual(["'self'", "'wasm-unsafe-eval'"])
        expect(policy['frame-ancestors']).toEqual(["'none'"])
        expect(policy['object-src']).toEqual(["'none'"])
        expect(policy['base-uri']).toEqual(["'self'"])
        expect(page['X-Frame-Options']).toBe('DENY')
        expect(page['Strict-Transport-Security']).toBe('max-age=63072000; includeSubDomains')
        expect(page['X-Content-Type-Options']).toBe('nosniff')
        expect(page['Referrer-Policy']).toBe('strict-origin-when-cross-origin')
        expect(page['Permissions-Policy']).toContain('microphone=()')
    })

    test('connections go only to the hosts the build calls', () => {
        const policy = directives(contentSecurityPolicy(PRODUCTION))
        expect(policy['connect-src']).toEqual([
            "'self'",
            'https://api.genflowly.com',
            'https://auth.genflowly.com',
            'https://o1.ingest.us.sentry.io',
            'https://abc123.execute-api.us-east-1.amazonaws.com',
            'https://*.s3.amazonaws.com',
            'https://*.s3.us-east-1.amazonaws.com',
        ])
        expect(policy['frame-src']).toEqual(['https://auth.genflowly.com'])
        expect(policy['form-action']).toEqual(["'self'", 'https://auth.genflowly.com'])
    })

    test('an attachment bucket on S3’s global host is also allowed on its regional host, and nothing else is added', () => {
        const connect = (env: Record<string, string>) => directives(contentSecurityPolicy({ REACT_APP_BACKEND_URL: '', ...env }))['connect-src']
        expect(connect({ ATTACHMENT_UPLOAD_ORIGINS: 'https://files-prod.s3.amazonaws.com', ATTACHMENT_UPLOAD_REGION: 'eu-west-2' }))
            .toEqual(["'self'", 'https://files-prod.s3.amazonaws.com', 'https://files-prod.s3.eu-west-2.amazonaws.com'])
        expect(connect({ ATTACHMENT_UPLOAD_ORIGINS: 'https://uploads.example.test', ATTACHMENT_UPLOAD_REGION: 'us-east-1' }))
            .toEqual(["'self'", 'https://uploads.example.test'])
        expect(connect({ ATTACHMENT_UPLOAD_ORIGINS: 'https://*.s3.amazonaws.com' })).toEqual(["'self'", 'https://*.s3.amazonaws.com'])
        expect(() => contentSecurityPolicy({ ...PRODUCTION, ATTACHMENT_UPLOAD_REGION: 'us-east-1; script-src *' }))
            .toThrow(/^ATTACHMENT_UPLOAD_REGION is not an AWS region$/)
        const env = fs.readFileSync(path.join(APP_DIR, '.env.production'), 'utf8')
        expect(env).toMatch(/^ATTACHMENT_UPLOAD_REGION=us-east-1$/m)
    })

    test("names Sentry's host and never its key", () => {
        expect(securityHeaders(PRODUCTION)).not.toContain('0123456789abcdef')
    })

    test('a build without Auth0, Sentry or a support API names none of them', () => {
        const policy = directives(contentSecurityPolicy({ REACT_APP_BACKEND_URL: '' }))
        expect(policy['connect-src']).toEqual(["'self'"])
        expect(policy['frame-src']).toEqual(["'none'"])
        expect(policy['form-action']).toEqual(["'self'"])
    })

    test('a conversation page is never indexed, and the static rules stay', () => {
        const file = securityHeaders(PRODUCTION, fs.readFileSync(path.join(APP_DIR, 'public', '_headers'), 'utf8'))
        expect(headersFor(file, '/chat/0b9d5a63-2f7e-4d5c-9a3b-1c2d3e4f5a6b')['X-Robots-Tag']).toBe('noindex, nofollow')
        expect(headersFor(file, '/build/0b9d5a63-2f7e-4d5c-9a3b-1c2d3e4f5a6b')['X-Robots-Tag']).toBe('noindex, nofollow')
        expect(headersFor(file, '/')['X-Robots-Tag']).toBeUndefined()
        expect(headersFor(file, '/.well-known/apple-app-site-association')['Content-Type']).toBe('application/json')
    })

    test('a setting that is no http(s) URL stops the build without echoing it', () => {
        expect(() => contentSecurityPolicy({ ...PRODUCTION, REACT_APP_SUPPORT_API_URL: "https://x.test; script-src 'unsafe-inline'" }))
            .toThrow(/^REACT_APP_SUPPORT_API_URL is not an http\(s\) URL$/)
        expect(() => contentSecurityPolicy({ ...PRODUCTION, REACT_APP_AUTH0_DOMAIN: 'auth.test/x' })).toThrow('REACT_APP_AUTH0_DOMAIN is not a host name')
        expect(() => contentSecurityPolicy({ ...PRODUCTION, REACT_APP_SENTRY_DSN: 'not a dsn' })).toThrow('REACT_APP_SENTRY_DSN is not a URL')
        expect(() => contentSecurityPolicy({ REACT_APP_AUTH0_DOMAIN: 'auth.genflowly.com' })).toThrow(/REACT_APP_BACKEND_URL must be set/)
    })

    test('the production build inlines no script, so script-src needs no inline allowance', () => {
        const html = fs.readFileSync(path.join(APP_DIR, 'public', 'index.html'), 'utf8')
        expect(html.match(/<script(?![^>]*\ssrc=)[^>]*>/g)).toBeNull()
        const env = fs.readFileSync(path.join(APP_DIR, '.env.production'), 'utf8')
        expect(env).toMatch(/^INLINE_RUNTIME_CHUNK=false$/m)
    })
})
