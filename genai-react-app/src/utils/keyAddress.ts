const SCHEME = 'https://'
const HOST_NAME = /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)+$/

/**
 * The address a request to `url` goes to, as a stored key's list has it: `https://` + host, and the
 * port unless it is 443. Null for one no key goes to. The cloud sends a key only to an address on its
 * list, so this reads a URL as the proxy does (KeyAddress.kt); genai-engine/tests/fixtures/key_addresses.json
 * has the cases.
 */
export function keyAddress(url: string): string | null {
    if (url.slice(0, SCHEME.length).toLowerCase() !== SCHEME || url.includes('\\')) return null
    const authority = url.slice(SCHEME.length).split(/[/?#]/, 1)[0]
    const colon = authority.indexOf(':')
    const host = (colon < 0 ? authority : authority.slice(0, colon)).toLowerCase().replace(/\.+$/, '')
    const port = colon < 0 ? '' : authority.slice(colon + 1)
    if (!HOST_NAME.test(host) || !/^[0-9]*$/.test(port) || Number(port) > 65535) return null
    return port === '' || Number(port) === 443 ? `${SCHEME}${host}` : `${SCHEME}${host}:${Number(port)}`
}

/** An address as the page shows it. */
export const shownAddress = (address: string): string => (address.startsWith(SCHEME) ? address.slice(SCHEME.length) : address)
