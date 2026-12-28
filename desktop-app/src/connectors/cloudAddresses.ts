import type { SealingKey } from './sealing';

const SCHEME = 'https://';
const HOST_NAME = /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)+$/;
/** The cloud's refusal of an address no key goes to from there. Param: `address`. */
const KEY_ADDRESS_INVALID = 'KEY_ADDRESS_INVALID';

/**
 * The address a request to `url` goes to, as the cloud lists it for a key: `https://` + host, and the
 * port unless it is 443. Null for one no key goes to from the cloud. Reads a URL as the proxy does
 * (KeyAddress.kt); genai-engine/tests/fixtures/key_addresses.json has the cases.
 */
export function keyAddress(url: string): string | null {
  if (url.slice(0, SCHEME.length).toLowerCase() !== SCHEME || url.includes('\\')) return null;
  const authority = url.slice(SCHEME.length).split(/[/?#]/, 1)[0];
  const colon = authority.indexOf(':');
  const host = (colon < 0 ? authority : authority.slice(0, colon)).toLowerCase().replace(/\.+$/, '');
  const port = colon < 0 ? '' : authority.slice(colon + 1);
  if (!HOST_NAME.test(host) || !/^[0-9]*$/.test(port) || Number(port) > 65535) return null;
  return port === '' || Number(port) === 443 ? `${SCHEME}${host}` : `${SCHEME}${host}:${Number(port)}`;
}

/** The address the cloud's reply says no key goes to, or null for any other reply. */
export function refusedAddress(body: unknown): string | null {
  const { code, params } = (body && typeof body === 'object' ? body : {}) as { code?: unknown; params?: { address?: unknown } | null };
  return code === KEY_ADDRESS_INVALID && typeof params?.address === 'string' ? params.address : null;
}

/**
 * Stores a connector's key in the cloud by `send`, for `origins`, those it may go to on this Mac: the
 * cloud sends it to no other. An address the cloud can't reach, such as a server on the person's own
 * network, is left out (`refused` reads it from the reply); null when that leaves none, and the key
 * stays on this Mac. A cloud that takes no addresses is sent none.
 */
export async function storeForAddresses<R>(
  key: SealingKey, origins: readonly string[], send: (addresses?: string[]) => Promise<R>, refused: (reply: R) => Promise<string | null> | string | null,
): Promise<R | null> {
  if (!key.takesAddresses || !origins.length) return send();
  let addresses = [...new Set(origins.map(keyAddress).filter((address): address is string => address !== null))];
  while (addresses.length) {
    const reply = await send(addresses);
    const without = await refused(reply);
    if (without === null || !addresses.includes(without)) return reply;
    addresses = addresses.filter((address) => address !== without);
  }
  return null;
}
