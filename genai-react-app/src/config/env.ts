export const config = {
    auth0: {
        domain: process.env.REACT_APP_AUTH0_DOMAIN ?? '',
        clientId: process.env.REACT_APP_AUTH0_CLIENT_ID ?? '',
        audience: process.env.REACT_APP_AUTH0_AUDIENCE ?? '',
    },
    backend: {
        baseUrl: process.env.REACT_APP_BACKEND_URL ?? 'https://api-development.genflowly.com',
    },
    support: {
        // The SupportStack API's POST URL; empty means this build can't send support requests.
        requestUrl: process.env.REACT_APP_SUPPORT_API_URL ?? '',
    },
    desktop: {
        // The Mac app's sign-in return page on 127.0.0.1 (desktop-app/src/main/browserSignIn.ts),
        // listed in this Auth0 application's Allowed Callback URLs. Empty: the Mac app signs in
        // inside its window, where passkeys and Touch ID can't work.
        signInCallback: process.env.REACT_APP_DESKTOP_SIGNIN_CALLBACK ?? '',
    },
    sentry: {
        // Empty turns Sentry off; only the production deploy sets it.
        dsn: process.env.REACT_APP_SENTRY_DSN ?? '',
        // The deployed commit, which matches the build to its uploaded source maps' release.
        release: process.env.REACT_APP_SENTRY_RELEASE ?? '',
    },
};
