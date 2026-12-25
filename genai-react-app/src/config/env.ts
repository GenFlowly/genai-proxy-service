import { sessionCheckDays } from '../utils/auth0Storage'

export const config = {
    auth0: {
        domain: process.env.REACT_APP_AUTH0_DOMAIN ?? '',
        clientId: process.env.REACT_APP_AUTH0_CLIENT_ID ?? '',
        audience: process.env.REACT_APP_AUTH0_AUDIENCE ?? '',
        // A build without an Auth0 application (the Mac build) mounts no Auth0Provider; the host's
        // identity signs the page in, and without one the page is signed out.
        configured: !!(process.env.REACT_APP_AUTH0_DOMAIN && process.env.REACT_APP_AUTH0_CLIENT_ID),
        // Where the SDK keeps the session's tokens. 'memory' (any other value) keeps them out of every
        // storage a script on the page can read, and a reload signs in again through Auth0's own session;
        // 'localstorage' keeps them on the device.
        cacheLocation: (process.env.REACT_APP_AUTH0_CACHE_LOCATION === 'localstorage' ? 'localstorage' : 'memory') as 'memory' | 'localstorage',
        // How long the SDK's "signed in here" hint cookie lasts. With tokens in memory, a reload signs in
        // again only while it exists, so it should match the Auth0 tenant's session lifetime.
        sessionCheckExpiryDays: sessionCheckDays(process.env.REACT_APP_AUTH0_SESSION_CHECK_DAYS),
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
    host: {
        // A fake host identity for Playwright and the local stack: local, cached or signedIn.
        // Empty: the page takes the identity its host announces, if any.
        identity: process.env.REACT_APP_HOST_IDENTITY ?? '',
    },
    landing: {
        // Where the front page's GitHub links go; empty hides them.
        githubUrl: process.env.REACT_APP_GITHUB_URL ?? '',
        // The iPhone app's App Store page; empty hides the link.
        iosAppUrl: process.env.REACT_APP_IOS_APP_URL ?? '',
        // The measured improvement the Agent maker section quotes; empty leaves the sentence out.
        agentImprovementPercent: process.env.REACT_APP_LANDING_AGENT_IMPROVEMENT_PERCENT ?? '',
    },
    sentry: {
        // Empty turns Sentry off; only the production deploy sets it.
        dsn: process.env.REACT_APP_SENTRY_DSN ?? '',
        // The deployed commit, which matches the build to its uploaded source maps' release.
        release: process.env.REACT_APP_SENTRY_RELEASE ?? '',
    },
};
