/** The marker the Mac app adds to its user agent (desktop-app/src/main/userAgent.ts). */
const DESKTOP_MARKER = /\bGenflowlyDesktop\//;

export function isDesktopApp(userAgent: string): boolean {
    return DESKTOP_MARKER.test(userAgent);
}

/**
 * Where Auth0 sends the person after they sign in. In the Mac app it's the Mac app's own return
 * page on this Mac: the Mac app opens the sign-in in the default browser, where passkeys and
 * Touch ID work, and finishes it in its window. Everywhere else, and in a build without the
 * return page set, it's this site, as always.
 */
export function signInRedirectUri(origin: string, userAgent: string, desktopCallback: string): string {
    return desktopCallback && isDesktopApp(userAgent) ? desktopCallback : origin;
}
