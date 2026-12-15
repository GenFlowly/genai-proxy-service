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

/**
 * Whether Auth0 may check for a session in a hidden frame when there's no refresh token. The frame
 * returns to the sign-in return address, and in the Mac app that's its own return page, which only
 * listens during a sign-in it started. There the frame would wait out Auth0's timeout (a minute on
 * the splash) for nothing, so the Mac app relies on refresh tokens alone.
 */
export function silentSignInInFrame(userAgent: string, desktopCallback: string): boolean {
    return !(desktopCallback && isDesktopApp(userAgent));
}
