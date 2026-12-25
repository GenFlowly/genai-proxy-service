// The response headers Cloudflare Pages serves the web app with (the build's `_headers`), made from the
// environment the build read, so the Content-Security-Policy names exactly the hosts that build calls:
// the API, Auth0, Sentry's ingest host, the support API and the attachment upload host. Every page
// gets the policy and the other security headers; a conversation page is never indexed. The rules
// in public/_headers (the app-site association's content type) follow unchanged.

const HOST = /^(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?$/i;
const SOURCE = /^(https?):\/\/((?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*(?::\d{1,5})?)(?:[/?#].*)?$/i;

// Cloudflare Pages ignores a header line longer than this.
const MAX_LINE = 2000;

const NOT_INDEXED = ['/chat/*', '/build/*'];

/** The policy source of a URL setting (scheme, host and port), or null when the setting is empty. Errors never echo the value. */
function urlSource(name, value) {
    const text = (value || '').trim();
    if (!text) return null;
    const match = SOURCE.exec(text);
    if (!match) throw new Error(`${name} is not an http(s) URL`);
    return `${match[1].toLowerCase()}://${match[2].toLowerCase()}`;
}

/** The https source of a host setting such as REACT_APP_AUTH0_DOMAIN, or null when it is empty. */
function hostSource(name, value) {
    const text = (value || '').trim();
    if (!text) return null;
    if (!HOST.test(text)) throw new Error(`${name} is not a host name`);
    return `https://${text.toLowerCase()}`;
}

/** Where Sentry events go for a DSN: its scheme and host, never its key. */
function dsnSource(value) {
    const text = (value || '').trim();
    if (!text) return null;
    let url;
    try {
        url = new URL(text);
    } catch {
        throw new Error('REACT_APP_SENTRY_DSN is not a URL');
    }
    return urlSource('REACT_APP_SENTRY_DSN', `${url.protocol}//${url.host}`);
}

function listSources(name, value) {
    return (value || '').split(/\s+/).filter(Boolean).map((item) => urlSource(name, item));
}

const S3_GLOBAL_HOST = /^https:\/\/(\*|(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*)\.s3\.amazonaws\.com$/;
const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d$/;

/**
 * Where the browser PUTs attachments: ATTACHMENT_UPLOAD_ORIGINS, and for each bucket named by S3's
 * global host its host in ATTACHMENT_UPLOAD_REGION as well. The proxy's presigner (region only, no
 * endpoint override) names the global host in us-east-1 and the regional one in any other region, or
 * when the AWS SDK is set to use regional endpoints in us-east-1.
 */
function attachmentSources(env) {
    const sources = listSources('ATTACHMENT_UPLOAD_ORIGINS', env.ATTACHMENT_UPLOAD_ORIGINS);
    const region = (env.ATTACHMENT_UPLOAD_REGION || '').trim().toLowerCase();
    if (!region) return sources;
    if (!AWS_REGION.test(region)) throw new Error('ATTACHMENT_UPLOAD_REGION is not an AWS region');
    return sources.flatMap((source) => {
        const bucket = S3_GLOBAL_HOST.exec(source);
        return bucket ? [source, `https://${bucket[1]}.s3.${region}.amazonaws.com`] : [source];
    });
}

function contentSecurityPolicy(env) {
    if (env.REACT_APP_BACKEND_URL === undefined) {
        throw new Error('REACT_APP_BACKEND_URL must be set: the policy names the API the build calls');
    }
    const auth0 = hostSource('REACT_APP_AUTH0_DOMAIN', env.REACT_APP_AUTH0_DOMAIN);
    const connect = [
        "'self'",
        urlSource('REACT_APP_BACKEND_URL', env.REACT_APP_BACKEND_URL),
        auth0,
        dsnSource(env.REACT_APP_SENTRY_DSN),
        urlSource('REACT_APP_SUPPORT_API_URL', env.REACT_APP_SUPPORT_API_URL),
        ...attachmentSources(env),
    ];
    const directives = [
        ['default-src', "'self'"],
        // Image resizing compiles WebAssembly; no script text is ever evaluated.
        ['script-src', "'self'", "'wasm-unsafe-eval'"],
        // The boot splash, KaTeX and CodeMirror write inline styles.
        ['style-src', "'self'", "'unsafe-inline'"],
        // Avatars, cited sites' icons and presigned attachment thumbnails.
        ['img-src', "'self'", 'data:', 'blob:', 'https:'],
        ['font-src', "'self'", 'data:'],
        ['connect-src', ...new Set(connect.filter(Boolean))],
        // Auth0's silent sign-in runs in a hidden frame.
        ['frame-src', auth0 || "'none'"],
        ['frame-ancestors', "'none'"],
        ['form-action', "'self'", auth0],
        ['base-uri', "'self'"],
        ['object-src', "'none'"],
        // The service worker, and the workers Auth0's token cache and image resizing start from blob: URLs.
        ['worker-src', "'self'", 'blob:'],
        ['manifest-src', "'self'"],
        ['upgrade-insecure-requests'],
    ];
    return directives.map((directive) => directive.filter(Boolean).join(' ')).join('; ');
}

/** The security headers every page of the app is served with. */
function pageHeaders(env) {
    return [
        ['Content-Security-Policy', contentSecurityPolicy(env)],
        ['Strict-Transport-Security', 'max-age=63072000; includeSubDomains'],
        ['X-Frame-Options', 'DENY'],
        ['X-Content-Type-Options', 'nosniff'],
        ['Referrer-Policy', 'strict-origin-when-cross-origin'],
        ['Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=(), usb=()'],
        ['Cross-Origin-Opener-Policy', 'same-origin-allow-popups'],
    ];
}

function rule(path, headers) {
    const lines = headers.map(([name, value]) => `  ${name}: ${value}`);
    const long = lines.find((line) => line.length > MAX_LINE);
    if (long) throw new Error(`${long.trim().split(':')[0]} for ${path} is longer than Cloudflare Pages reads`);
    return [path, ...lines].join('\n');
}

/** The `_headers` file for a build made with `env`; `staticRules` is public/_headers. */
function securityHeaders(env, staticRules = '') {
    const rules = [
        rule('/*', pageHeaders(env)),
        ...NOT_INDEXED.map((path) => rule(path, [['X-Robots-Tag', 'noindex, nofollow']])),
    ];
    const kept = staticRules.trim();
    return `${[...rules, ...(kept ? [kept] : [])].join('\n')}\n`;
}

module.exports = { contentSecurityPolicy, securityHeaders };
