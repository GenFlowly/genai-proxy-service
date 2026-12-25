import React from 'react';
import { useNavigate } from 'react-router';
import { Auth0Provider } from '@auth0/auth0-react';
import { QueryClientProvider } from '@tanstack/react-query';
import { ErrorBoundary } from '@genflowly/component-library';
import { AuthProvider } from './context/AuthContext';
import { ThemeProvider } from './context/ThemeContext';
import { SplashScreenDismisser } from './components/common/SplashScreen/SplashScreen';
import { queryClient } from './queryClient';
import AppContent from './AppContent';
import { config } from "./config/env";
import { useVisualViewportHeight } from './hooks/useVisualViewportHeight';
import { signInRedirectUri, silentSignInInFrame } from './utils/desktopApp';

/** Last-resort fallback when something throws outside any inner boundary — a blank tab is worse than this. */
function AppCrashedFallback(): React.ReactElement {
  return (
    <div style={{ padding: '2rem', textAlign: 'center' }}>
      <p>Something went wrong. Please reload the page.</p>
      <button onClick={() => window.location.reload()}>Reload</button>
    </div>
  );
}

/**
 * Auth0's provider for a build that has an Auth0 application. A build without one (the Mac build,
 * whose identity the host announces) renders the app without it: the SDK's context stub is never
 * called into, and AuthContext treats the missing session as signed out.
 */
function SignInProvider({ children }: { children: React.ReactElement }): React.ReactElement {
  const { domain, clientId, audience, configured } = config.auth0;
  const navigate = useNavigate();

  const onRedirectCallback = (appState: any) => {
    const returnTo = appState?.returnTo || window.location.pathname;
    if (appState?.returnState) navigate(returnTo, { state: appState.returnState });
    else navigate(returnTo);
  };

  if (!configured) return children;
  return (
    <Auth0Provider
      domain={domain}
      clientId={clientId}
      authorizationParams={{
        audience: audience,
        redirect_uri: signInRedirectUri(window.location.origin, navigator.userAgent, config.desktop.signInCallback),
        scope: "openid profile email offline_access"
      }}
      onRedirectCallback={onRedirectCallback}
      cacheLocation={config.auth0.cacheLocation}
      sessionCheckExpiryDays={config.auth0.sessionCheckExpiryDays}
      useRefreshTokens={true}
      useRefreshTokensFallback={silentSignInInFrame(navigator.userAgent, config.desktop.signInCallback)}
    >
      {children}
    </Auth0Provider>
  );
}

export default function App(): React.ReactElement {
  useVisualViewportHeight();

  return (
    <SignInProvider>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <AuthProvider>
            <SplashScreenDismisser />
            <ErrorBoundary fallback={<AppCrashedFallback />}>
              <AppContent />
            </ErrorBoundary>
          </AuthProvider>
        </ThemeProvider>
      </QueryClientProvider>
    </SignInProvider>
  );
}