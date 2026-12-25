import { DEFAULT_BACKEND_URL } from './backend.ts'

// The response headers Cloudflare Pages serves the admin panel with (the build's `_headers`), made from the
// environment the build read, so the Content-Security-Policy names exactly the hosts the panel calls: the
// API and Auth0. Nothing of the panel is ever framed or indexed.

const HOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?$/i
const SOURCE = /^(https?):\/\/([a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?)(?:[/?#].*)?$/i

// Cloudflare Pages ignores a header line longer than this.
const MAX_LINE = 2000

export type BuildEnv = Record<string, string | undefined>

/** The policy source of a URL setting (scheme, host and port). Errors never echo the value. */
function urlSource(name: string, value: string): string | null {
    const text = value.trim()
    if (!text) return null
    const match = SOURCE.exec(text)
    if (!match) throw new Error(`${name} is not an http(s) URL`)
    return `${match[1].toLowerCase()}://${match[2].toLowerCase()}`
}

function hostSource(name: string, value: string | undefined): string | null {
    const text = (value ?? '').trim()
    if (!text) return null
    if (!HOST.test(text)) throw new Error(`${name} is not a host name`)
    return `https://${text.toLowerCase()}`
}

export function contentSecurityPolicy(env: BuildEnv): string {
    const auth0 = hostSource('VITE_AUTH0_DOMAIN', env.VITE_AUTH0_DOMAIN)
    const connect = ["'self'", urlSource('VITE_BACKEND_URL', env.VITE_BACKEND_URL ?? DEFAULT_BACKEND_URL), auth0]
    const directives: (string | null)[][] = [
        ['default-src', "'self'"],
        // The library's image resizing compiles WebAssembly; no script text is ever evaluated.
        ['script-src', "'self'", "'wasm-unsafe-eval'"],
        // KaTeX and CodeMirror write inline styles.
        ['style-src', "'self'", "'unsafe-inline'"],
        ['img-src', "'self'", 'data:', 'blob:', 'https:'],
        ['font-src', "'self'", 'data:'],
        ['connect-src', ...new Set(connect.filter(Boolean))],
        // Auth0's silent sign-in runs in a hidden frame.
        ['frame-src', auth0 ?? "'none'"],
        ['frame-ancestors', "'none'"],
        ['form-action', "'self'", auth0],
        ['base-uri', "'self'"],
        ['object-src', "'none'"],
        // Auth0's in-memory token cache and the library's image resizing run workers from blob: URLs.
        ['worker-src', "'self'", 'blob:'],
        ['manifest-src', "'self'"],
        ['upgrade-insecure-requests'],
    ]
    return directives.map(directive => directive.filter(Boolean).join(' ')).join('; ')
}

/** The `_headers` file for a build made with `env`. */
export function securityHeaders(env: BuildEnv): string {
    const headers: [string, string][] = [
        ['Content-Security-Policy', contentSecurityPolicy(env)],
        ['Strict-Transport-Security', 'max-age=63072000; includeSubDomains'],
        ['X-Frame-Options', 'DENY'],
        ['X-Content-Type-Options', 'nosniff'],
        ['Referrer-Policy', 'strict-origin-when-cross-origin'],
        ['Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()'],
        ['Cross-Origin-Opener-Policy', 'same-origin-allow-popups'],
        ['X-Robots-Tag', 'noindex, nofollow'],
    ]
    const lines = headers.map(([name, value]) => `  ${name}: ${value}`)
    const long = lines.find(line => line.length > MAX_LINE)
    if (long) throw new Error(`${long.trim().split(':')[0]} is longer than Cloudflare Pages reads`)
    return ['/*', ...lines].join('\n') + '\n'
}
