/** The server's code for a good token whose account isn't there any more. */
export const ACCOUNT_GONE_CODE = 'ACCOUNT_PROFILE_NOT_FOUND';

/**
 * Whether the server says that the account is deleted. What follows deletes the account's keys from
 * this Mac for good, so a 404 or 410 alone is not enough: a route that isn't there answers one too.
 */
export function saysAccountGone(status: number, body: unknown): boolean {
  return (status === 404 || status === 410) && !!body && typeof body === 'object' && (body as { code?: unknown }).code === ACCOUNT_GONE_CODE;
}
