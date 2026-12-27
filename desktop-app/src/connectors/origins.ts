import type { StoredConnector } from '../store/buildStore';

/**
 * The origin of an address or a request's URL template. One whose host holds a placeholder, or a
 * character that ends the host in one URL reader and not in another (a backslash, an `@`, a space, an
 * escape), has none: what the person is shown here could be another server for the cloud.
 */
function originOf(raw: string): string | null {
  const address = raw.trim();
  const authority = /^https?:\/\/([^/?#]*)/i.exec(address)?.[1];
  if (!authority || /[\\@%{}\s\p{Cc}]/u.test(authority)) return null;
  try {
    return new URL(address.split('{{')[0]).origin;
  } catch {
    return null;
  }
}

/** The origins an OpenAPI connector's operations call, from each operation's request URL template. */
export function operationOrigins(operations: readonly unknown[]): string[] {
  const origins = new Set<string>();
  for (const operation of operations) {
    let request: unknown = (operation as { request?: unknown } | null)?.request;
    if (typeof request === 'string') {
      try {
        request = JSON.parse(request);
      } catch {
        continue;
      }
    }
    const template = (request as { url?: unknown } | null)?.url;
    const origin = typeof template === 'string' ? originOf(template) : null;
    if (origin?.startsWith('https://')) origins.add(origin);
  }
  return [...origins].sort();
}

/** Where a connector's key is sent: an MCP server's origin, or those an API connector's operations call. Null where not every one of them can be told. */
export function connectorOrigins(connector: Pick<StoredConnector, 'kind' | 'ref' | 'operations'>): string[] | null {
  if (connector.kind === 'openapi') {
    const each = connector.operations.map((operation) => operationOrigins([operation]));
    return each.length && each.every((origins) => origins.length) ? [...new Set(each.flat())].sort() : null;
  }
  const origin = originOf(connector.ref);
  return origin ? [origin] : null;
}

/**
 * The origins of the addresses a key was typed for. One that is no address is left out, and so is one
 * with a letter outside ASCII: it can look like another address on the page, and the question at its
 * first use spells it out.
 */
export function originsOf(addresses: readonly unknown[]): string[] {
  return [...new Set(addresses.map((address) => (typeof address === 'string' && /^\p{ASCII}*$/u.test(address) ? originOf(address) : null)).filter((origin): origin is string => origin !== null))];
}
