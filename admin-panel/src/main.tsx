// Stylesheets first: the panel's own CSS modules then load after the library's and win ties
import '@genflowly/component-library/dist/main.css'
import './index.css'
import './shell/base.css'
import React from 'react'
import ReactDOM from 'react-dom/client'
import { Auth0Provider } from '@auth0/auth0-react'
import { BrowserRouter } from 'react-router-dom'
import './i18n'
import App from './App'
import { config } from './config/env'
import { ThemeProvider, applyStoredTheme } from './shell/ThemeContext'

applyStoredTheme()

ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
        <Auth0Provider
            domain={config.auth0.domain}
            clientId={config.auth0.clientId}
            authorizationParams={{
                redirect_uri: window.location.origin,
                audience: config.auth0.audience,
                ...(config.auth0.scope ? { scope: config.auth0.scope } : {}),
            }}
            cacheLocation="localstorage"
            useRefreshTokens={config.auth0.useRefreshTokens}
        >
            <ThemeProvider>
                <BrowserRouter>
                    <App />
                </BrowserRouter>
            </ThemeProvider>
        </Auth0Provider>
    </React.StrictMode>
)
